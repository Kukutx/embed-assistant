import { readFileSync } from "node:fs";
import { join } from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { expect, test as base } from "@playwright/test";

/** What e2e/start-server.mjs seeded: the admin key and the demo widget. */
export const seed = () => JSON.parse(readFileSync(join(import.meta.dirname, ".seed.json"), "utf8"));
const adminKey = () => seed().adminKey;

/**
 * A page that fails the test on any uncaught script error or console error, so a broken module
 * import or a runtime error in a page shows up even when the page still looks fine.
 */
const expectedErrors = new WeakMap();

/** Lets one console error that the test provokes on purpose through; every other one still fails it. */
export function allowConsoleError(page, pattern) {
  expectedErrors.set(page, [...(expectedErrors.get(page) ?? []), pattern]);
}

export const test = base.extend({
  page: async ({ page }, use) => {
    const errors = [];
    page.on("pageerror", (err) => errors.push(`pageerror: ${err.message}`));
    page.on("console", (msg) => msg.type() === "error" && errors.push(`console: ${msg.text()} ${msg.location().url}`));
    await use(page);
    const expected = expectedErrors.get(page) ?? [];
    expect(errors.filter((e) => !expected.some((re) => re.test(e))), "script errors in the console").toEqual([]);
  },
});
export { expect };

/** Opens the console in English and signs in with the admin key the seed printed. */
export async function signIn(page, { lang = "en" } = {}) {
  await page.addInitScript((l) => {
    if (!localStorage.getItem("embed-assistant-admin-lang")) localStorage.setItem("embed-assistant-admin-lang", l);
  }, lang);
  await page.goto("/admin/");
  await page.locator('input[type="password"]').fill(adminKey());
  await page.locator('form button[type="submit"]').last().click();
  await expect(title(page)).toBeVisible();
}

/** The heading of the page on screen (the next page is built off screen while it loads). */
export const title = (page) => page.locator("section.page:not(.pending) #page-title");

/** Opens a page from the menu and waits until its content has loaded. */
export async function openPage(page, view) {
  await page.locator(`.nav [data-view="${view}"]`).click();
  await expect(page).toHaveURL(new RegExp(`#/${view}`));
  await expect(page.locator("section.page:not(.pending) .loading")).toHaveCount(0);
  await expect(page.locator("section.page[aria-busy]")).toHaveCount(0);
}

/** Every page in the menu, as the signed-in key sees it. */
export const menuViews = (page) => page.locator(".nav [data-view]").evaluateAll((els) => els.map((el) => el.dataset.view));

/**
 * Accessibility check with axe-core (WCAG 2.1 A and AA rules). Fails on serious and critical
 * violations; `include` limits it to part of the page.
 */
export async function expectAccessible(page, { include } = {}) {
  let builder = new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]);
  if (include) builder = builder.include(include);
  const { violations } = await builder.analyze();
  const serious = violations
    .filter((v) => v.impact === "serious" || v.impact === "critical")
    .map((v) => `${v.id} (${v.impact}): ${v.help} — ${v.nodes.slice(0, 3).map((n) => n.target.join(" ") + " " + (n.any[0]?.message ?? "")).join(", ")}`);
  expect(serious, "accessibility violations").toEqual([]);
}

/**
 * Adds fixed boxes after the widget, as accessibility and cookie widgets do (on a tie, the later one is on top).
 * Returns the centre of each box.
 */
export async function addOverlays(page, boxes) {
  return page.evaluate((list) => {
    return list.map(({ z, ...pos }) => {
      const el = document.createElement("div");
      el.className = "test-overlay";
      Object.assign(el.style, { position: "fixed", zIndex: String(z), background: "rgba(200,0,0,.4)", ...pos });
      document.body.appendChild(el);
      const r = el.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    });
  }, boxes);
}

/** Whether the widget is the topmost element at that point (its Shadow DOM shows as the host). */
export const widgetOnTop = (page, { x, y }) => page.evaluate(([px, py]) => document.elementFromPoint(px, py)?.hasAttribute("data-embed-assistant") ?? false, [x, y]);
