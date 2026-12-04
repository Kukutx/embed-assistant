import { expect, expectAccessible, menuViews, openPage, signIn, signInAs, test, title } from "./helpers.js";

/** Fails on any refused or failed admin API call the pages make. */
function watchApi(page) {
  const failed = [];
  page.on("response", (r) => {
    if (r.url().includes("/v1/admin/") && r.status() >= 400) failed.push(`${r.request().method()} ${new URL(r.url()).pathname} → ${r.status()}`);
  });
  return failed;
}

test("a viewer opens every page of their menu without a refusal", async ({ page }) => {
  const failed = watchApi(page);
  await signInAs(page, "viewer");
  const views = await menuViews(page);
  // Statistics and configuration to read; no conversations, team, audit log or settings.
  expect(views).toEqual(["overview", "insights", "assistants", "models", "knowledge", "actions", "playbooks", "mcp", "evals", "widgets", "webhooks"]);
  for (const view of views) {
    await openPage(page, view);
    await expect(title(page)).toHaveText(await page.locator(`.nav [data-view="${view}"]`).innerText());
    await expect(page.locator("section.page:not(.pending) .notice.error")).toHaveCount(0);
  }
  await openPage(page, "insights");
  // The figures stay; the lists that quote visitors are replaced by one card that says why.
  await expect(page.getByRole("heading", { name: "What visitors wrote" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Knowledge gaps" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Top questions" })).toHaveCount(0);
  await expectAccessible(page);
  // A page outside the menu, typed in the address bar, shows the first page instead.
  await page.goto("/admin/#/conversations");
  await expect(title(page)).toHaveText("Overview");
  await page.goto("/admin/#/settings");
  await page.reload();
  await expect(title(page)).toHaveText("Overview");
  expect(failed).toEqual([]);
});

test("an admin is not offered the owner-only controls, and an owner is", async ({ page, browser }) => {
  const failed = watchApi(page);
  await signInAs(page, "admin");
  await openPage(page, "assistants");
  await expect(page.locator("main").getByRole("button", { name: "Edit" }).first()).toBeVisible();
  await expect(page.locator("main").getByRole("button", { name: "Delete" })).toHaveCount(0);
  await expect(page.locator(".owner-note")).toHaveText("Only an Owner can delete an assistant: its widgets and all their conversations are deleted with it.");
  await expectAccessible(page);
  await openPage(page, "widgets");
  await expect(page.locator("main").getByRole("button", { name: "Delete" })).toHaveCount(0);
  await expect(page.locator(".owner-note")).toContainText("Only an Owner can delete a widget");
  await openPage(page, "settings");
  const retention = page.locator('input[name="retentionDays"]');
  await expect(retention).toHaveAttribute("readonly", "");
  await expect(page.locator("label", { has: retention })).toContainText("Only an Owner can change how long conversations are kept.");
  await openPage(page, "team");
  await expect(page.locator("form select[name=role] option")).toContainText(["Viewer: statistics only, no conversations"]);
  await expect(page.locator("form select[name=role] option", { hasText: /^Owner/ })).toHaveCount(0);
  expect(failed).toEqual([]);

  // The admin key acts as an owner: the same controls are there.
  const owner = await browser.newPage();
  await signIn(owner);
  await openPage(owner, "assistants");
  await expect(owner.locator("main").getByRole("button", { name: "Delete" }).first()).toBeVisible();
  await expect(owner.locator(".owner-note")).toHaveCount(0);
  await openPage(owner, "settings");
  await expect(owner.locator('input[name="retentionDays"]')).not.toHaveAttribute("readonly", "");
  await owner.close();
});
