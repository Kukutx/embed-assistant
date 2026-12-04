import { allowConsoleError, expect, expectAccessible, menuViews, openPage, seed, signIn, test, title } from "./helpers.js";

test("refuses a wrong admin key and stays on the sign-in page", async ({ page }) => {
  await page.goto("/admin/");
  await page.locator('input[type="password"]').fill("ea_admin_wrong");
  // The refused key is a 401 from the API; the browser logs that failed request on its own.
  allowConsoleError(page, /status of 401 .*\/v1\/admin\/me$/);
  await page.locator('form button[type="submit"]').last().click();
  await expect(page.locator(".login .notice")).toBeVisible();
  await expect(page.locator(".nav")).toHaveCount(0);
});

for (const lang of ["en", "it", "zh"]) {
  test(`opens every page in the menu (${lang})`, async ({ page }) => {
    await signIn(page, { lang });
    await expect(page.locator("html")).toHaveAttribute("lang", lang);
    const views = await menuViews(page);
    expect(views.length).toBeGreaterThan(10);
    for (const view of views) {
      await openPage(page, view);
      await expect(page.locator(`.nav [data-view="${view}"]`)).toHaveAttribute("aria-current", "page");
      await expect(title(page)).toHaveText(await page.locator(`.nav [data-view="${view}"]`).innerText());
    }
  });
}

for (const colorScheme of ["light", "dark"]) {
  test(`every page meets WCAG 2.1 AA (axe, ${colorScheme} theme)`, async ({ page }) => {
    await page.emulateMedia({ colorScheme });
    await page.goto("/admin/");
    await expectAccessible(page);
    await signIn(page);
    for (const view of await menuViews(page)) {
      await openPage(page, view);
      await expectAccessible(page);
    }
  });
}

test("asks before deleting, in the console's own dialog", async ({ page }) => {
  await signIn(page);
  await openPage(page, "webhooks");
  // A webhook to delete: created through the API so the test does not depend on the form.
  const created = await page.evaluate(async () => {
    const r = await fetch("/v1/admin/webhooks", {
      method: "POST",
      headers: { authorization: `Bearer ${sessionStorage.getItem("embed-assistant-admin-key")}`, "content-type": "application/json" },
      body: JSON.stringify({ url: "https://hooks.example.com/e2e", events: ["conversation.created"] }),
    });
    return r.ok;
  });
  expect(created).toBe(true);
  await openPage(page, "overview");
  await openPage(page, "webhooks");
  await expect(page.locator("main")).toContainText("hooks.example.com");
  await page.getByRole("button", { name: "Delete" }).first().click();
  const dialog = page.locator("dialog[open]");
  await expect(dialog).toHaveAccessibleDescription(/Delete this webhook\?/);
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.locator("main")).toContainText("hooks.example.com");
  await page.getByRole("button", { name: "Delete" }).first().click();
  await page.locator("dialog[open]").getByRole("button", { name: "Delete" }).click();
  await expect(page.locator("main")).not.toContainText("hooks.example.com");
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

test("connects an AI model and explains why a private address is refused", async ({ page }) => {
  await signIn(page);
  await openPage(page, "models");
  await page.getByRole("button", { name: "Connect a model" }).click();
  const dialog = page.locator("dialog[open]");
  await dialog.getByLabel("Kind of server").selectOption("ollama");
  await expect(dialog.getByLabel("Server address (base URL)")).toHaveValue("http://localhost:11434/v1");
  await dialog.getByRole("combobox", { name: /^Model/ }).fill("llama3.3");
  await expectAccessible(page, { include: "dialog[open]" });
  // The test server keeps the default: no calls to private addresses typed in the console.
  await dialog.getByRole("button", { name: "Test the connection" }).click();
  await expect(dialog.locator(".notice.error")).toContainText("OUTBOUND_ALLOW_PRIVATE_NETWORKS");
  await dialog.getByRole("textbox", { name: "Another alias" }).fill("support");
  await dialog.getByRole("button", { name: "Connect", exact: true }).click();
  await expect(page.locator("dialog[open]")).toHaveCount(0);
  const main = page.locator("main");
  await expect(main).toContainText("llama3.3");
  await expect(main.locator("table").first()).toContainText("support");
  await expect(main.locator(".chain").first()).toContainText("connected here");
  await page.getByRole("button", { name: "Disconnect" }).click();
  await page.locator("dialog[open]").getByRole("button", { name: "Disconnect" }).click();
  await expect(main).toContainText("No models connected here yet");
});

test("sets up an assistant and its widget in one step", async ({ page, context }) => {
  await signIn(page);
  await openPage(page, "assistants");
  await page.getByRole("button", { name: "Quick setup" }).click();
  const dialog = page.locator("dialog[open]");
  const choices = dialog.getByRole("radio");
  await expect(choices.first()).toBeFocused();
  expect(await choices.count()).toBeGreaterThan(3);
  await expectAccessible(page, { include: "dialog[open]" });
  await choices.nth(1).check();
  await dialog.getByLabel(/^Address/).fill("not a web address");
  await dialog.getByRole("button", { name: "Create" }).click();
  await expect(dialog.locator(".notice.error")).toContainText("does not look like a web address");
  // No website: nothing is crawled, and the widget is allowed on this server for the sample page.
  await dialog.getByLabel(/^Address/).fill("");
  await dialog.getByLabel(/^Name/).fill("Quick setup e2e");
  await dialog.getByRole("button", { name: "Create" }).click();
  await expect(dialog).toContainText("Your assistant is ready.");
  await expect(dialog.locator("pre")).toContainText("<script");
  const [demo] = await Promise.all([context.waitForEvent("page"), dialog.getByRole("link", { name: "Try it on a sample page" }).click()]);
  await expect(demo.getByRole("button", { name: "Virtual assistant" })).toBeVisible();
  await demo.close();
  await dialog.getByRole("button", { name: "Close" }).first().click();
  await expect(page.locator("main")).toContainText("Quick setup e2e");
});

test("offers an AI draft in the inbox, and says when no model can write one", async ({ page }) => {
  await signIn(page);
  // A visitor asks for a person on the demo widget (allowed on this server's own origin).
  const ok = await page.evaluate(async (widgetId) => {
    const post = (path, body, token) =>
      fetch(path, { method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) }).then((r) => r.json());
    const { token } = await post("/v1/sessions", { widgetId, anonymousId: "e2e-inbox-draft-visitor-0001" });
    const conv = await post("/v1/conversations", {}, token);
    await post(`/v1/conversations/${conv.id}/runs`, { content: "Can a person help me with my invoice?" }, token);
    const r = await fetch(`/v1/conversations/${conv.id}/handoff`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ reason: "invoice question" }) });
    return r.ok;
  }, seed().widgetId);
  expect(ok).toBe(true);
  await openPage(page, "inbox");
  await page.locator(".inbox-item").first().click();
  await page.getByRole("button", { name: "Draft with AI" }).click();
  // The test server has no language model: the console says what is needed instead of failing silently.
  allowConsoleError(page, /status of 409 .*\/draft$/);
  await expect(page.locator(".inbox-pane .notice.error")).toContainText("needs a language model");
  await expect(page.getByRole("textbox", { name: "Reply" })).toHaveValue("");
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

test("saves a source's description, shows it again when editing, and removes it", async ({ page }) => {
  await signIn(page);
  await openPage(page, "knowledge");
  const name = `Offices ${Date.now()}`;
  const description = "Offices: opening hours, addresses and phone numbers.";
  const edit = async () => {
    await page.locator("tr", { hasText: name }).getByRole("button", { name: "Edit" }).click();
    return page.locator("dialog[open]");
  };
  await page.getByRole("button", { name: "Add knowledge" }).click();
  const dialog = page.locator("dialog[open]");
  await dialog.getByLabel("Name").fill(name);
  await dialog.getByLabel("Type").selectOption("manual");
  await dialog.getByLabel("Description").fill(description);
  await dialog.getByRole("button", { name: "Add", exact: true }).click();
  await expect(page.locator("dialog[open]")).toHaveCount(0);
  let form = await edit();
  await expect(form.getByLabel("Description")).toHaveValue(description);
  await form.getByLabel("Description").fill("");
  await form.getByRole("button", { name: "Save" }).click();
  await expect(page.locator("dialog[open]")).toHaveCount(0);
  form = await edit();
  await expect(form.getByLabel("Description")).toHaveValue("");
});

test("saves an API source's date order and shows it again when editing", async ({ page }) => {
  await signIn(page);
  await openPage(page, "knowledge");
  const name = `News API ${Date.now()}`;
  await page.getByRole("button", { name: "Add knowledge" }).click();
  const dialog = page.locator("dialog[open]");
  await dialog.getByLabel("Name").fill(name);
  await dialog.getByLabel("Type").selectOption("api");
  await dialog.getByRole("textbox", { name: "URL", exact: true }).fill("https://example.com/api/news");
  await dialog.getByLabel("Title field (required)").fill("title");
  await dialog.getByLabel("Content fields (required)").fill("body");
  await expect(dialog.getByLabel("Date order")).toHaveValue("dmy");
  await dialog.getByLabel("Date order").selectOption("mdy");
  await dialog.getByRole("button", { name: "Add", exact: true }).click();
  await expect(page.locator("dialog[open]")).toHaveCount(0);
  await page.locator("tr", { hasText: name }).getByRole("button", { name: "Edit" }).click();
  await expect(page.locator("dialog[open]").getByLabel("Date order")).toHaveValue("mdy");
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
