// The console with the keyboard and assistive technology: where the focus goes, and what screen readers are told.
import AxeBuilder from "@axe-core/playwright";
import { expect, openPage, signIn, test, title } from "./helpers.js";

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
