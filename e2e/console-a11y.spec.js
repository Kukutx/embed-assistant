// The console with the keyboard, assistive technology and quick clicks: where the focus goes, what screen readers are
// told, and which form opens.
import AxeBuilder from "@axe-core/playwright";
import { expect, openPage, seed, signIn, test, title } from "./helpers.js";

test("the skip link jumps over the menu to the page and is a skip link to axe (region)", async ({ page }) => {
  await signIn(page);
  for (const view of ["overview", "assistants"]) {
    await openPage(page, view);
    // Content outside every landmark: only a skip link with a target of its own is allowed there.
    const { violations } = await new AxeBuilder({ page }).withRules(["region"]).analyze();
    expect(violations.flatMap((v) => v.nodes.map((n) => n.html)), view).toEqual([]);
  }
  // The first Tab on a page just loaded.
  await page.reload();
  await expect(title(page)).toBeVisible();
  await page.keyboard.press("Tab");
  const skip = page.getByRole("link", { name: "Skip to main content" });
  await expect(skip).toBeFocused();
  await expect(skip).toBeInViewport();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("main")).toBeFocused();
  // The page stays as it was: the hash router does not take the link for a page.
  await expect(page).toHaveURL(/#\/assistants$/);
});

test("a dialog opens on its first field, or on its title when it has nothing to change", async ({ page }) => {
  await signIn(page);
  await openPage(page, "assistants");
  await page.getByRole("button", { name: "Edit" }).first().click();
  await expect(page.getByRole("dialog").getByRole("textbox", { name: /^Name\b/ })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);

  await openPage(page, "widgets");
  await page.getByRole("button", { name: "Embed" }).first().click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading").first()).toBeFocused();
  // From the title, Tab goes on to the dialog's controls.
  await page.keyboard.press("Tab");
  await expect(dialog.getByRole("button", { name: "Close" }).first()).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
});

test("a busy button keeps the keyboard focus, after a save and when the dialog it opened closes", async ({ page }) => {
  await signIn(page);
  await openPage(page, "settings");
  const save = page.getByRole("main").getByRole("button", { name: "Save" }).first();
  // The save waits until released: meanwhile the button says it is busy, keeps the focus and ignores presses.
  let release;
  const held = new Promise((r) => (release = r));
  let saves = 0;
  await page.route("**/v1/admin/settings", async (route) => {
    if (route.request().method() !== "PATCH") return route.fallback();
    saves++;
    await held;
    return route.fallback();
  });
  await save.focus();
  await page.keyboard.press("Enter");
  await expect(save).toHaveAttribute("aria-busy", "true");
  await expect(save).toHaveAttribute("aria-disabled", "true");
  await expect(save).toBeFocused();
  await page.keyboard.press("Enter");
  release();
  await expect(page.getByRole("main").getByText("Saved.", { exact: true })).toBeVisible();
  expect(saves).toBe(1);
  await expect(save).not.toHaveAttribute("aria-busy");
  await expect(save).not.toHaveAttribute("aria-disabled");
  await expect(save).toBeFocused();

  // A dialog opened from a busy button gives the focus back to it when it closes.
  await openPage(page, "widgets");
  const embed = page.getByRole("button", { name: "Embed" }).first();
  await embed.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(embed).toBeFocused();
});

test("Edit and New open one form at a time: clicks while a form is being read are ignored", async ({ page }) => {
  await signIn(page);
  const headers = { authorization: `Bearer ${seed().adminKey}` };
  for (const [view, items, newLabel] of [
    ["assistants", "/v1/admin/assistants", "New assistant"],
    ["widgets", "/v1/admin/widgets", "New widget"],
  ]) {
    const [first] = await (await page.request.get(items, { headers })).json();
    // The item's read waits until released, as on a slow network.
    let release;
    const held = new Promise((r) => (release = r));
    const path = `**${items}/${first.id}`;
    await page.route(path, async (route) => {
      if (route.request().method() === "GET") await held;
      return route.fallback();
    });
    await openPage(page, view);
    await page.getByRole("row").filter({ has: page.getByText(first.name, { exact: true }) }).getByRole("button", { name: "Edit" }).click();
    await page.getByRole("button", { name: newLabel }).click();
    // New reads nothing held: with its own guard it would open its form now.
    await page.waitForTimeout(1000);
    await expect(page.getByRole("dialog"), view).toHaveCount(0);
    release();
    await expect(page.getByRole("dialog", { name: `Edit ${first.name}` })).toBeVisible();
    await page.waitForTimeout(500);
    await expect(page.getByRole("dialog"), view).toHaveCount(1);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await page.unroute(path);
    // Once it is closed, New opens its form again.
    await page.getByRole("button", { name: newLabel }).click();
    await expect(page.getByRole("dialog", { name: newLabel })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
  }
});
