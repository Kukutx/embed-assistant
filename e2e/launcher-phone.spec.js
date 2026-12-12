import { answeringAssistant, buttonPictures, expect, openPaused, test } from "./helpers.js";

// The button styles and hints of 1.0.47 on a phone (touch): a tap opens the chat and leaves no hint behind, the
// picture with text and its hint above it stay on the screen, and a tap on a question asks it.
const Q1 = "How do I renew my identity card?";

let town;
test.beforeAll(async ({ request }) => {
  town = await answeringAssistant(request);
});
test.afterAll(async ({ request }) => {
  await town?.remove(request);
});

const hint = (page) => page.locator(".ga-teaser");

test("a tap opens the chat and leaves no hint behind", async ({ page, request }) => {
  const w = await town.widget(request, { launcherStyle: "pill", launcherLabel: "Ask the town", teaserOnHover: true, teaser: "Questions?", teaserDelay: 120 });
  await page.goto(`/demo?widget=${w.id}`);
  const button = page.getByRole("button", { name: "Ask the town" });
  await button.tap();
  // On a phone the chat covers the screen, the button included.
  await expect(page.getByRole("dialog", { name: "Town assistant" })).toBeVisible();
  await expect(hint(page)).toHaveCount(0);
  await page.getByRole("button", { name: "Close chat" }).first().tap();
  await expect(button).toBeVisible();
  await expect(button).toHaveAttribute("aria-expanded", "false");
  await page.waitForTimeout(1500);
  await expect(hint(page)).toHaveCount(0);
});

test("the picture with text and its rotating hint fit the screen; a tap on a question asks it", async ({ page, request }) => {
  const pictures = await buttonPictures(page);
  const w = await town.widget(request, {
    launcherStyle: "avatar-capsule",
    launcherSize: 64,
    launcherLabel: "Ask the town",
    iconUrl: pictures.still,
    teaserMode: "rotate",
    teaser: "Questions about the registry office? Ask me.",
    teaserDelay: 2,
  });
  await openPaused(page, w.id);
  const width = page.viewportSize().width;
  const button = page.getByRole("button", { name: "Ask the town" });
  const bubble = await button.locator(".ga-launcher-label").boundingBox();
  expect(bubble.x).toBeGreaterThanOrEqual(0);
  await page.clock.runFor(2000);
  await expect(hint(page)).toBeVisible();
  // The hint shows above the button, inside the screen; the bubble stays.
  await expect(button.locator(".ga-launcher-label")).toBeVisible();
  const box = await hint(page).boundingBox();
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(width);
  expect(box.y + box.height).toBeLessThanOrEqual((await button.boundingBox()).y);
  await page.clock.runFor(4000);
  // The hint holds all its lines, the one shown visible.
  await expect(page.locator(".ga-teaser-text .ga-now")).toHaveText(Q1);
  await page.clock.resume();
  await page.locator(".ga-teaser-text").tap();
  await expect(page.locator(".ga-msg-user").last()).toContainText(Q1);
});

test("a long hint above the picture with text stays on the screen", async ({ page, request }) => {
  const pictures = await buttonPictures(page);
  const long = "Questions about the registry office, identity cards, certificates, residence or opening hours? Ask me: I answer from the town's pages.";
  const w = await town.widget(request, { launcherStyle: "avatar-capsule", launcherSize: 64, launcherLabel: "Ask the town", iconUrl: pictures.still, teaser: long, teaserDelay: 0 });
  await page.goto(`/demo?widget=${w.id}`);
  await expect(hint(page)).toBeVisible();
  // The hint comes in with a short animation (real time).
  await page.waitForTimeout(400);
  const { height } = page.viewportSize();
  const box = await hint(page).boundingBox();
  const button = await page.getByRole("button", { name: "Ask the town" }).boundingBox();
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize().width);
  expect(box.y + box.height).toBeLessThanOrEqual(button.y);
  expect(box.y + box.height).toBeLessThanOrEqual(height);
});

test("beside the picture, a long button text takes two lines on a narrow screen instead of being cut", async ({ page, request }) => {
  const pictures = await buttonPictures(page);
  const text = "Ask the town's virtual helper";
  const w = await town.widget(request, { launcherStyle: "avatar-capsule", launcherSize: 64, launcherLabel: text, iconUrl: pictures.still });
  // A 390 px phone with text at 130 %: 300 px of page.
  await page.setViewportSize({ width: 300, height: 650 });
  await page.goto(`/demo?widget=${w.id}`);
  const label = page.getByRole("button", { name: text }).locator(".ga-launcher-label");
  await expect(label).toHaveText(text);
  const fits = await label.evaluate((el) => [el.scrollHeight <= el.clientHeight + 1, el.scrollWidth <= el.clientWidth + 1, Math.round(el.getBoundingClientRect().height)]);
  expect(fits.slice(0, 2)).toEqual([true, true]);
  // Two lines, within the screen.
  expect(fits[2]).toBeGreaterThan(50);
  const box = await label.boundingBox();
  expect(box.x).toBeGreaterThanOrEqual(0);
});

test("a tap on the hint's × leaves the focus where it was, without the greeting", async ({ page, request }) => {
  const w = await town.widget(request, { teaserMode: "rotate", teaserOnHover: true, teaser: "Questions?", teaserDelay: 0 });
  await page.goto(`/demo?widget=${w.id}`);
  await expect(hint(page)).toBeVisible();
  await page.locator(".ga-teaser-close").tap();
  await expect(hint(page)).toHaveCount(0);
  const onButton = () => page.evaluate(() => !!document.activeElement?.shadowRoot?.activeElement?.classList.contains("ga-launcher"));
  for (const wait of [300, 1200]) {
    await page.waitForTimeout(wait);
    expect(await onButton()).toBe(false);
    await expect(hint(page)).toHaveCount(0);
  }
});
