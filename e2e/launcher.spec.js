import { answeringAssistant, buttonPictures, expect, expectAccessible, openPaused, seed, test } from "./helpers.js";

// The button styles and hints of 1.0.47 on the demo page, with the real loader: styles, sizes, the greeting on hover
// and focus, the rotating hint with the suggested questions, the moving image, and reduced motion. Widgets of their
// own, so the seeded one stays as the other tests expect it.
const Q1 = "How do I renew my identity card?";
const Q2 = "When is the registry office open?";

let town;
test.beforeAll(async ({ request }) => {
  town = await answeringAssistant(request);
});
test.afterAll(async ({ request }) => {
  await town?.remove(request);
});

const launcher = (page) => page.locator(".ga-launcher");
const hint = (page) => page.locator(".ga-teaser");
const hintText = (page) => page.locator(".ga-teaser-text");
/** The page's requests for the styles' file. */
const lookFiles = (page) => {
  const seen = [];
  page.on("request", (r) => /\/widget\/launcher\.[0-9a-f]{10}\.js$/.test(r.url()) && seen.push(r.url()));
  return seen;
};
/** Moves the focus to the button with the keyboard (Tab), as a visitor does. */
async function tabToButton(page) {
  for (let i = 0; i < 40; i++) {
    await page.keyboard.press("Tab");
    if (await page.evaluate(() => document.querySelector("[data-m-ai-a]")?.shadowRoot?.activeElement?.classList.contains("ga-launcher"))) return;
  }
  throw new Error("the button never got the focus");
}

test("a widget without the new settings fetches no extra file and keeps its button", async ({ page }) => {
  const seen = lookFiles(page);
  await page.goto(`/demo?widget=${seed().widgetId}`);
  await expect(launcher(page)).toBeVisible();
  expect(await launcher(page).evaluate((b) => [b.className, b.offsetWidth, b.offsetHeight])).toEqual(["ga-launcher", 56, 56]);
  await page.waitForLoadState("networkidle");
  expect(seen).toEqual([]);
});

test("each style and size draws its button, with the label as its name", async ({ page, request }) => {
  const pictures = await buttonPictures(page);
  const seen = lookFiles(page);
  for (const [style, size] of [
    ["icon", 56],
    ["pill", 64],
    ["avatar", 72],
    ["avatar-capsule", 64],
  ]) {
    const w = await town.widget(request, { launcherStyle: style, launcherSize: size, launcherLabel: "Ask the town", iconUrl: pictures.still });
    await page.goto(`/demo?widget=${w.id}`);
    const button = page.getByRole("button", { name: "Ask the town" });
    await expect(button).toBeVisible();
    const box = await button.boundingBox();
    if (style === "icon" || style === "avatar") {
      expect([Math.round(box.width), Math.round(box.height)], style).toEqual([size, size]);
      await expect(button.locator(".ga-launcher-label"), style).toBeHidden();
    } else if (style === "pill") {
      expect(Math.round(box.height), style).toBe(size - 4);
      await expect(button.locator(".ga-launcher-label")).toHaveText("Ask the town");
    } else {
      // The picture round at the size, the text in a bubble beside it, within the window.
      const disc = await button.locator(".ga-look-img").boundingBox();
      expect([Math.round(disc.width), Math.round(disc.height)]).toEqual([size, size]);
      const bubble = await button.locator(".ga-launcher-label").boundingBox();
      expect(bubble.x + bubble.width).toBeLessThan(disc.x);
      expect(bubble.x).toBeGreaterThan(0);
    }
    if (style.startsWith("avatar")) await expect(button.locator("img.ga-look-img")).toHaveAttribute("src", pictures.still);
  }
  expect(seen.length).toBeGreaterThan(0);
  await expectAccessible(page);
});

test("a pill or a bubble without a button text shows the built-in name", async ({ page, request }) => {
  const w = await town.widget(request, { launcherStyle: "avatar-capsule" });
  await page.goto(`/demo?widget=${w.id}`);
  const button = page.getByRole("button", { name: "Virtual assistant" });
  await expect(button).toBeVisible();
  expect(await button.evaluate((b) => getComputedStyle(b, "::after").content)).toBe('"Virtual assistant"');
});

test("the greeting shows on hover at once, stays on the hint, goes a second after the pointer leaves", async ({ page, request }) => {
  const w = await town.widget(request, { teaserOnHover: true, teaser: "Questions about the registry office?", teaserDelay: 120 });
  await page.goto(`/demo?widget=${w.id}`);
  await expect(launcher(page)).toBeVisible();
  await expect(hint(page)).toHaveCount(0);
  await launcher(page).hover();
  await expect(hintText(page)).toHaveText("Questions about the registry office?");
  await expect(hint(page)).not.toHaveAttribute("role", /./);
  // Onto the hint: it stays.
  await hintText(page).hover();
  await page.waitForTimeout(1500);
  await expect(hint(page)).toBeVisible();
  // Away: still there for a moment, then gone.
  await page.mouse.move(5, 5);
  await page.waitForTimeout(400);
  await expect(hint(page)).toBeVisible();
  await expect(hint(page)).toHaveCount(0, { timeout: 2000 });
  // Esc closes it at once, wherever the focus is.
  await launcher(page).hover();
  await expect(hint(page)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(hint(page)).toHaveCount(0);
});

test("the greeting shows on keyboard focus, and Esc closes it", async ({ page, request }) => {
  const w = await town.widget(request, { teaserOnHover: true, teaser: "Questions about the registry office?", teaserDelay: 120 });
  await page.goto(`/demo?widget=${w.id}`);
  await expect(launcher(page)).toBeVisible();
  await tabToButton(page);
  await expect(hintText(page)).toHaveText("Questions about the registry office?");
  await page.keyboard.press("Escape");
  await expect(hint(page)).toHaveCount(0);
  // Focus elsewhere: nothing comes back by itself.
  await page.keyboard.press("Shift+Tab");
  await page.waitForTimeout(1200);
  await expect(hint(page)).toHaveCount(0);
});

test("the chat closed from the keyboard gives the focus back to the button without the greeting", async ({ page, request }) => {
  const w = await town.widget(request, { teaserOnHover: true, teaser: "Questions about the registry office?", teaserDelay: 120 });
  await page.goto(`/demo?widget=${w.id}`);
  await expect(launcher(page)).toBeVisible();
  await tabToButton(page);
  await expect(hintText(page)).toHaveText("Questions about the registry office?");
  await page.keyboard.press("Enter");
  await expect(launcher(page)).toHaveAttribute("aria-expanded", "true");
  await expect(hint(page)).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(launcher(page)).toHaveAttribute("aria-expanded", "false");
  await expect.poll(() => page.evaluate(() => document.querySelector("[data-m-ai-a]")?.shadowRoot?.activeElement?.classList.contains("ga-launcher"))).toBe(true);
  await page.waitForTimeout(500);
  await expect(hint(page)).toHaveCount(0);
});

test("the hint rotates with the suggested questions: 4 s each, a pause, three rounds, never announced", async ({ page, request }) => {
  const w = await town.widget(request, { teaserMode: "rotate", teaser: "Questions about the registry office?", teaserDelay: 1 });
  await openPaused(page, w.id);
  const at = async (ms) => {
    await page.clock.runFor(ms);
    return (await hint(page).count()) ? hintText(page).textContent() : null;
  };
  // Round 1 from 1 s: greeting, Q1, Q2, then 8 s without; round 2 from 21 s; round 3 from 41 s, over at 53 s.
  expect(await at(1000)).toBe("Questions about the registry office?");
  await expect(hint(page)).not.toHaveAttribute("role", /./);
  await expect(page.locator(".ga-teaser [aria-live], .ga-teaser[aria-live]")).toHaveCount(0);
  expect(await at(4000)).toBe(Q1);
  expect(await at(4000)).toBe(Q2);
  expect(await at(4000)).toBeNull();
  expect(await at(8000)).toBe("Questions about the registry office?");
  expect(await at(12000)).toBeNull();
  expect(await at(8000)).toBe("Questions about the registry office?");
  expect(await at(12000)).toBeNull();
  // No fourth round (it would show at 61 s).
  expect(await at(8000)).toBeNull();
  expect(await at(4000)).toBeNull();
  expect(await at(60_000)).toBeNull();
  // Not closed: the next page rotates again.
  await page.reload();
  await expect.poll(async () => (await page.clock.runFor(20), launcher(page).isVisible())).toBe(true);
  expect(await at(1000)).toBe("Questions about the registry office?");
  // Its ×: gone for the rest of the tab, also on the next page.
  await page.getByRole("button", { name: "Dismiss" }).click();
  await expect(hint(page)).toHaveCount(0);
  expect(await at(30_000)).toBeNull();
  await page.reload();
  await expect.poll(async () => (await page.clock.runFor(20), launcher(page).isVisible())).toBe(true);
  expect(await at(30_000)).toBeNull();
});

test("opening the chat ends the rotation for the rest of the tab", async ({ page, request }) => {
  const w = await town.widget(request, { teaserMode: "rotate", teaser: "Questions?", teaserDelay: 0 });
  await openPaused(page, w.id);
  await page.clock.runFor(100);
  await expect(hint(page)).toBeVisible();
  await page.clock.resume();
  await launcher(page).click();
  await expect(launcher(page)).toHaveAttribute("aria-expanded", "true");
  await expect(hint(page)).toHaveCount(0);
  await page.getByRole("button", { name: "Close chat" }).first().click();
  await page.waitForTimeout(5000);
  await expect(hint(page)).toHaveCount(0);
  await page.reload();
  await expect(launcher(page)).toBeVisible();
  await page.waitForTimeout(5000);
  await expect(hint(page)).toHaveCount(0);
});

/** Waits for the rotating hint to show `question`, then clicks it (time flows again for the chat). */
async function clickQuestion(page, question) {
  await page.clock.runFor(4100);
  await expect(hintText(page)).toHaveText(question);
  await page.clock.resume();
  await hintText(page).click();
}

test("a click on a question asks it", async ({ page, request }) => {
  const w = await town.widget(request, { teaserMode: "rotate", teaser: "Questions?", teaserDelay: 0 });
  await openPaused(page, w.id);
  await clickQuestion(page, Q1);
  await expect(page.locator(".ga-msg-user").last()).toContainText(Q1);
  await expect(page.locator(".ga-msg-assistant").last()).toContainText(/appointment/i, { timeout: 15_000 });
});

test("a click on the greeting opens the chat and asks nothing", async ({ page, request }) => {
  const w = await town.widget(request, { teaserMode: "rotate", teaser: "Questions?", teaserDelay: 0 });
  await openPaused(page, w.id);
  await page.clock.runFor(100);
  await expect(hintText(page)).toHaveText("Questions?");
  await page.clock.resume();
  await hintText(page).click();
  await expect(launcher(page)).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByRole("textbox").last()).toBeVisible();
  await expect(page.locator(".ga-msg-user")).toHaveCount(0);
});

test("a question clicked where the privacy notice must be acknowledged first waits for it", async ({ page, request }) => {
  const notice = `http://localhost:${process.env.E2E_PORT ?? 8788}/privacy-notice`;
  const w = await town.widget(request, { teaserMode: "rotate", teaser: "Questions?", teaserDelay: 0, privacyUrl: notice, privacyAck: { enabled: true } });
  await openPaused(page, w.id);
  await clickQuestion(page, Q1);
  const block = page.getByRole("group", { name: "Privacy notice", exact: true });
  await expect(block).toBeVisible();
  await expect(page.locator(".ga-msg-user")).toHaveCount(0);
  await block.getByRole("button", { name: "I have read" }).click();
  const input = page.getByRole("textbox").last();
  await expect(input).toHaveValue(Q1);
  await input.press("Enter");
  await expect(page.locator(".ga-msg-user").last()).toContainText(Q1);
});

test("a widget for signed-in people only shows the greeting alone, which opens the sign-in", async ({ page, request }) => {
  const w = await town.widget(request, { teaserMode: "rotate", teaser: "Questions?", teaserDelay: 0 }, { access: "signed-in" });
  await openPaused(page, w.id);
  await page.clock.runFor(100);
  await expect(hintText(page)).toHaveText("Questions?");
  await expect(hint(page)).toHaveAttribute("role", "status");
  await page.clock.runFor(12_000);
  await expect(hintText(page)).toHaveText("Questions?");
  await page.clock.resume();
  await hintText(page).click();
  await expect(page.locator(".ga-signin")).toBeVisible();
  await expect(page.locator(".ga-msg-user")).toHaveCount(0);
});

for (const [name, theme] of [
  ["with the new settings", { teaserMode: "rotate", teaser: "Questions?", teaserDelay: 0 }],
  ["without them", { teaser: "Questions?", teaserDelay: 0 }],
]) {
  test(`a paused widget shows no hint, ${name}; its button opens the paused chat`, async ({ page, request }) => {
    const w = await town.widget(request, theme);
    const pause = await request.post(`/v1/admin/widgets/${w.id}/pause`, { headers: { authorization: `Bearer ${seed().adminKey}` }, data: { mode: "notice" } });
    expect(pause.ok(), await pause.text()).toBe(true);
    await openPaused(page, w.id);
    await page.clock.runFor(30_000);
    await expect(hint(page)).toHaveCount(0);
    await page.clock.resume();
    await launcher(page).click();
    await expect(page.getByText("The assistant is paused for now. Please try again later.")).toBeVisible();
    await expect(page.locator(".ga-msg-user")).toHaveCount(0);
  });
}

test("a line stays while the pointer is on the hint, then gets its full time", async ({ page, request }) => {
  const w = await town.widget(request, { teaserMode: "rotate", teaser: "Questions?", teaserDelay: 0 });
  await openPaused(page, w.id);
  await page.clock.runFor(4100);
  await expect(hintText(page)).toHaveText(Q1);
  await hintText(page).hover();
  await page.clock.runFor(20_000);
  await expect(hintText(page)).toHaveText(Q1);
  await page.mouse.move(5, 5);
  await page.clock.runFor(3900);
  await expect(hintText(page)).toHaveText(Q1);
  await page.clock.runFor(200);
  await expect(hintText(page)).toHaveText(Q2);
});

test("the moving image plays at most 5 s without a hint, again on hover, and stops once the chat was opened", async ({ page, request }) => {
  const pictures = await buttonPictures(page);
  const w = await town.widget(request, { launcherStyle: "avatar", iconUrl: pictures.still, iconUrlAnimated: pictures.moving });
  await openPaused(page, w.id);
  const img = launcher(page).locator("img");
  await expect(img).toHaveAttribute("src", pictures.moving);
  await page.clock.runFor(4500);
  await expect(img).toHaveAttribute("src", pictures.moving);
  await page.clock.runFor(1000);
  await expect(img).toHaveAttribute("src", pictures.still);
  await page.clock.runFor(60_000);
  await expect(img).toHaveAttribute("src", pictures.still);
  await launcher(page).hover();
  await expect(img).toHaveAttribute("src", pictures.moving);
  await page.mouse.move(5, 5);
  await expect(img).toHaveAttribute("src", pictures.still);
  await page.clock.resume();
  await launcher(page).click();
  await page.getByRole("button", { name: "Close chat" }).first().click();
  await launcher(page).hover();
  await page.waitForTimeout(300);
  await expect(launcher(page).locator("img")).toHaveAttribute("src", pictures.still);
});

test("under reduced motion: the greeting only, still, as today's hint, and no moving image", async ({ page, request }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  const pictures = await buttonPictures(page);
  const w = await town.widget(request, { launcherStyle: "avatar-capsule", launcherLabel: "Ask the town", iconUrl: pictures.still, iconUrlAnimated: pictures.moving, teaserMode: "rotate", teaser: "Questions?", teaserDelay: 1 });
  await openPaused(page, w.id);
  await page.clock.runFor(1000);
  await expect(hintText(page)).toHaveText("Questions?");
  await expect(hint(page)).toHaveAttribute("role", "status");
  await page.clock.runFor(12_000);
  await expect(hintText(page)).toHaveText("Questions?");
  await expect(launcher(page).locator("img")).toHaveAttribute("src", pictures.still);
  expect(pictures.requested.filter((u) => u.endsWith("/moving.svg"))).toEqual([]);
});
