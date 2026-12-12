import { answeringAssistant, buttonPictures, expect, expectAccessible, openPage, openPaused, seed, signIn, test } from "./helpers.js";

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
/** The line the hint shows: the styles' hint holds all its lines, one visible; the loader's holds its one line. */
const hintText = (page) => page.locator(".ga-teaser-text .ga-now, .ga-teaser-text:not(:has(.ga-line))");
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

test("settings saved at the values that change nothing fetch no extra file and keep today's button", async ({ page, request }) => {
  const seen = lookFiles(page);
  const w = await town.widget(request, { teaserMode: "once", launcherSize: 56, launcherStyle: "icon", teaserOnHover: false, iconUrlAnimated: null });
  await page.goto(`/demo?widget=${w.id}`);
  await expect(launcher(page)).toBeVisible();
  expect(await launcher(page).evaluate((b) => [b.className, b.offsetWidth, b.offsetHeight, b.querySelector("svg").getBoundingClientRect().width])).toEqual(["ga-launcher", 56, 56, 30]);
  // The pill with a button text is today's button; the hint on hover without a hint message shows nothing.
  const pill = await town.widget(request, { launcherStyle: "pill", launcherLabel: "Ask the town", teaserOnHover: true });
  await page.goto(`/demo?widget=${pill.id}`);
  await expect(launcher(page)).toHaveClass("ga-launcher ga-pill");
  await page.waitForLoadState("networkidle");
  expect(seen).toEqual([]);
});

test("a styles file that has not come after 3 s: today's button and hint; coming later, it changes nothing", async ({ page, request }) => {
  let release;
  const late = new Promise((r) => (release = r));
  await page.route(/\/widget\/launcher\.[0-9a-f]{10}\.js$/, async (route) => {
    await late;
    await route.continue();
  });
  const w = await town.widget(request, { launcherStyle: "avatar-capsule", launcherLabel: "Ask the town", teaser: "Questions?", teaserDelay: 0 });
  const t0 = Date.now();
  await page.goto(`/demo?widget=${w.id}`);
  await expect(launcher(page)).toBeVisible({ timeout: 6000 });
  expect(Date.now() - t0).toBeGreaterThan(2500);
  await expect(launcher(page)).toHaveClass("ga-launcher ga-pill");
  await expect(page.locator(".ga-teaser-text")).toHaveText("Questions?");
  release();
  await page.waitForTimeout(1000);
  await expect(launcher(page)).toHaveClass("ga-launcher ga-pill");
  await expect(page.locator(".ga-teaser")).toHaveAttribute("role", "status");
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
  // It has shown: the next page of the tab, a reload too, keeps the button still.
  await page.reload();
  await expect.poll(async () => (await page.clock.runFor(20), launcher(page).isVisible())).toBe(true);
  expect(await at(1000)).toBeNull();
  expect(await at(30_000)).toBeNull();
});

test("the rotation shows on the first page of a tab only; a new tab rotates again, and its × ends it there", async ({ page, request, context }) => {
  const w = await town.widget(request, { teaserMode: "rotate", teaser: "Questions?", teaserDelay: 1, teaserOnHover: true });
  await openPaused(page, w.id);
  await page.clock.runFor(1000);
  await expect(hintText(page)).toHaveText("Questions?");
  await page.goto(`/demo?widget=${w.id}&page=2`);
  await expect(launcher(page)).toBeVisible();
  await page.clock.runFor(20_000);
  await expect(hint(page)).toHaveCount(0);
  // The greeting on hover still shows there.
  await launcher(page).hover();
  await expect(hintText(page)).toHaveText("Questions?");
  // A new tab: its own session, its own rotation.
  const tab = await context.newPage();
  await openPaused(tab, w.id);
  await tab.clock.runFor(1000);
  await expect(hintText(tab)).toHaveText("Questions?");
  await tab.getByRole("button", { name: "Dismiss" }).click();
  await expect(hint(tab)).toHaveCount(0);
  await tab.clock.runFor(30_000);
  await expect(hint(tab)).toHaveCount(0);
  await tab.close();
});

test("the rotating hint keeps one size while its lines change; a question says what a press does", async ({ page, request }) => {
  const w = await town.widget(request, { teaserMode: "rotate", teaser: "Hi!", teaserDelay: 1 });
  await openPaused(page, w.id);
  const boxes = [];
  for (const line of ["Hi!", Q1, Q2]) {
    await page.clock.runFor(boxes.length ? 4000 : 1000);
    await expect(hintText(page)).toHaveText(line);
    // After the hint's short entrance (it runs on real time).
    await page.waitForTimeout(400);
    const b = await hint(page).boundingBox();
    boxes.push([Math.round(b.x), Math.round(b.y), Math.round(b.width), Math.round(b.height)]);
  }
  expect(boxes[1]).toEqual(boxes[0]);
  expect(boxes[2]).toEqual(boxes[0]);
  const press = page.locator(".ga-teaser-text");
  await expect(press).toHaveAccessibleName(Q2);
  await expect(press).toHaveAccessibleDescription("Sends the question to the virtual assistant");
});

test("a page that opens the chat at load shows no hint while the chat comes", async ({ page, request }) => {
  let release;
  const late = new Promise((r) => (release = r));
  await page.route(/\/widget\/assistant\.[0-9a-f]{10}\.js$/, async (route) => {
    await late;
    await route.continue();
  });
  const w = await town.widget(request, { teaserMode: "rotate", teaser: "Questions?", teaserDelay: 0, teaserOnHover: true });
  await page.goto(`/demo?widget=${w.id}&open=true`);
  await expect(launcher(page)).toBeVisible();
  await page.waitForTimeout(2500);
  await expect(hint(page)).toHaveCount(0);
  release();
  await expect(launcher(page)).toHaveAttribute("aria-expanded", "true");
  await expect(hint(page)).toHaveCount(0);
});

test('data-teaser="" on a page shows no hint there, the rotation and the hover included', async ({ page, request }) => {
  const w = await town.widget(request, { teaserMode: "rotate", teaser: "Questions?", teaserDelay: 0, teaserOnHover: true });
  // A page of the demo's site with its own tag.
  await page.route("**/teaser-off", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><html lang="en"><body><main><h1>Page</h1></main><script src="/widget/loader.js" data-widget-id="${w.id}" data-teaser=""></script></body></html>`,
    }),
  );
  await page.clock.install();
  await page.clock.pauseAt(Date.now() + 1000);
  await page.goto("/teaser-off");
  await expect.poll(async () => (await page.clock.runFor(20), launcher(page).isVisible())).toBe(true);
  for (let i = 0; i < 6; i++) {
    await page.clock.runFor(2000);
    await expect(hint(page)).toHaveCount(0);
  }
  await launcher(page).hover();
  await page.waitForTimeout(300);
  await expect(hint(page)).toHaveCount(0);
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

test("the white circle and the ring follow the picture on the button, still or moving, either one not square", async ({ page, request }) => {
  const pictures = await buttonPictures(page);
  // A crest taller than wide, still or moving (registered after: the later route answers first).
  await page.route(/^https:\/\/images\.example\.test\/crest(-moving)?\.svg$/, (route) =>
    route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 96"><path d="M0 0h80v60L40 96 0 60z" fill="#b8860b"/></svg>' }),
  );
  // What the visitor sees: the button white under the picture (beside the text, a disc under it).
  const white = () =>
    launcher(page).evaluate((l) =>
      l.classList.contains("ga-l-capsule") ? getComputedStyle(l, "::before").content !== "none" : getComputedStyle(l).backgroundColor === "rgb(255, 255, 255)",
    );
  for (const style of ["avatar", "avatar-capsule"])
    for (const [still, moving, tall] of [
      ["https://images.example.test/crest.svg", pictures.moving, "still"],
      [pictures.still, "https://images.example.test/crest-moving.svg", "moving"],
    ]) {
      const what = `${style}, the ${tall} picture tall`;
      const w = await town.widget(request, { launcherStyle: style, launcherLabel: "Ask the town", iconUrl: still, iconUrlAnimated: moving });
      await openPaused(page, w.id);
      const img = launcher(page).locator("img");
      await expect(img).toHaveAttribute("src", moving);
      await expect.poll(white, { message: `${what}: moving` }).toBe(tall === "moving");
      await page.clock.runFor(5500);
      await expect(img).toHaveAttribute("src", still);
      await expect.poll(white, { message: `${what}: after the motion` }).toBe(tall === "still");
      await launcher(page).hover();
      await expect(img).toHaveAttribute("src", moving);
      await expect.poll(white, { message: `${what}: on hover` }).toBe(tall === "moving");
      await page.mouse.move(5, 5);
      await expect(img).toHaveAttribute("src", still);
      await expect.poll(white, { message: `${what}: after the hover` }).toBe(tall === "still");
    }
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

test("a greeting on hover stays while the pointer rests on the button; the rotation waits, then goes on", async ({ page, request }) => {
  const w = await town.widget(request, { teaserMode: "rotate", teaser: "Questions?", teaserDelay: 1, teaserOnHover: true });
  await openPaused(page, w.id);
  // Round 1 from 1 s to 13 s, then the pause.
  await page.clock.runFor(13_000);
  await expect(hint(page)).toHaveCount(0);
  await launcher(page).hover();
  await expect(hintText(page)).toHaveText("Questions?");
  // Round 2 would run from 21 s to 33 s.
  for (let i = 0; i < 6; i++) {
    await page.clock.runFor(4000);
    await expect(hintText(page)).toHaveText("Questions?");
    await expect(page.locator(".ga-teaser .ga-line")).toHaveCount(1);
  }
  await page.mouse.move(5, 5);
  await page.clock.runFor(1000);
  await expect(hint(page)).toHaveCount(0);
  await page.clock.runFor(3000);
  await expect(hintText(page)).toHaveText("Questions?");
  await expect(page.locator(".ga-teaser .ga-line")).toHaveCount(3);
});

test("beside the picture with text: the hint shows above the button, the bubble stays, and a pointer resting on the bubble keeps both steady", async ({ page, request }) => {
  const pictures = await buttonPictures(page);
  const w = await town.widget(request, { launcherStyle: "avatar-capsule", launcherLabel: "Ask the town, we are here", iconUrl: pictures.still, teaser: "Hi!", teaserDelay: 1, teaserOnHover: true });
  await openPaused(page, w.id);
  const label = launcher(page).locator(".ga-launcher-label");
  const box = await label.boundingBox();
  // Shown once by itself: the loader's hint above the button, as with every style; the bubble stays as it is.
  await page.clock.runFor(1000);
  await expect(hintText(page)).toHaveText("Hi!");
  await expect(hint(page)).toHaveAttribute("role", "status");
  await page.clock.resume();
  await page.waitForTimeout(300);
  await expect(label).toHaveCSS("visibility", "visible");
  expect(await label.boundingBox()).toEqual(box);
  const button = await launcher(page).boundingBox();
  const above = await hint(page).boundingBox();
  expect(above.y + above.height).toBeLessThanOrEqual(button.y);
  // A press on the bubble opens the chat: nothing unseen takes it.
  expect(await label.evaluate((el) => el.getRootNode().elementFromPoint(el.getBoundingClientRect().x + 20, el.getBoundingClientRect().y + el.offsetHeight / 2) === el)).toBe(true);
  await page.getByRole("button", { name: "Dismiss" }).click();
  await expect(hint(page)).toHaveCount(0);
  // The pointer rests on the far end of the bubble (the greeting is shorter): it shows and stays, the button keeps its
  // size.
  await page.mouse.move(box.x - 200, box.y - 200);
  await page.mouse.move(box.x + 8, box.y + box.height / 2);
  await expect(hintText(page)).toHaveText("Hi!");
  // Hovered, the button rises by 1 px as today's does (a short transition); then it stays put.
  await page.waitForTimeout(400);
  const hovered = await label.boundingBox();
  expect({ ...hovered, y: 0 }).toEqual({ ...box, y: 0 });
  expect(Math.abs(hovered.y - box.y)).toBeLessThanOrEqual(1);
  const seen = [];
  for (let i = 0; i < 12; i++) {
    await page.waitForTimeout(250);
    seen.push((await hint(page).count()) > 0);
  }
  expect(seen.every(Boolean)).toBe(true);
  expect(await label.boundingBox()).toEqual(hovered);
});

for (const how of ["the keyboard", "the mouse"])
  test(`the hint's × pressed with ${how} closes the greeting for good under a resting pointer`, async ({ page, request }) => {
    const pictures = await buttonPictures(page);
    const w = await town.widget(request, { launcherStyle: "avatar-capsule", launcherLabel: "Ask the town, we are here", iconUrl: pictures.still, teaser: "Hi, how can I help you today?", teaserDelay: 0, teaserOnHover: true });
    await page.goto(`/demo?widget=${w.id}`);
    await expect(hintText(page)).toHaveText("Hi, how can I help you today?");
    await page.waitForTimeout(400);
    const close = page.getByRole("button", { name: "Dismiss" });
    if (how === "the keyboard") {
      // The pointer rests on the hint's text, the × pressed from the keyboard.
      const text = await page.locator(".ga-teaser-text").boundingBox();
      await page.mouse.move(text.x + text.width / 2, text.y + text.height / 2);
      await close.focus();
      await page.keyboard.press("Enter");
    } else await close.click();
    for (const wait of [100, 500, 900, 1500]) {
      await page.waitForTimeout(wait);
      await expect(hint(page)).toHaveCount(0);
    }
  });

test("a hint closed from the keyboard gives the focus to the button, without the greeting", async ({ request, context }) => {
  const pictures = await buttonPictures(context);
  const rotating = await town.widget(request, { teaserMode: "rotate", teaserOnHover: true, teaser: "Questions about the registry office?", teaserDelay: 0 });
  // The picture with text, the hint once: the loader's own hint.
  const single = await town.widget(request, { launcherStyle: "avatar-capsule", launcherLabel: "Ask the town", iconUrl: pictures.still, teaser: "Hi, how can I help you today?", teaserDelay: 0 });
  for (const [how, w, key, inside] of [
    ["Enter on the ×", rotating, "Enter", ".ga-teaser-close"],
    ["Esc on a line", rotating, "Escape", ".ga-teaser-text"],
    ["Enter on the loader's ×", single, "Enter", ".ga-teaser-close"],
    ["Esc on the loader's hint", single, "Escape", ".ga-teaser-text"],
  ]) {
    // Each in a tab of its own: the rotation shows on a tab's first page.
    const tab = await context.newPage();
    await tab.goto(`/demo?widget=${w.id}`);
    await expect(hint(tab)).toBeVisible();
    await tab.locator(inside).focus();
    await tab.keyboard.press(key);
    await expect(hint(tab), how).toHaveCount(0);
    await expect
      .poll(() => tab.evaluate(() => document.activeElement?.matches("[data-m-ai-a]") && document.activeElement.shadowRoot.activeElement?.classList.contains("ga-launcher")), { message: how })
      .toBe(true);
    for (const wait of [300, 1200]) {
      await tab.waitForTimeout(wait);
      await expect(hint(tab), `${how}: no greeting`).toHaveCount(0);
    }
    await tab.close();
  }
});

test("a hint closed with a click, or by a virtual click while the focus is on the page, leaves the focus where it was", async ({ request, context }) => {
  const w = await town.widget(request, { teaserMode: "rotate", teaserOnHover: true, teaser: "Questions about the registry office?", teaserDelay: 0 });
  for (const how of ["a mouse click on the ×", "a virtual click on the × with the focus on the page's own button"]) {
    // Each in a tab of its own: the rotation shows on a tab's first page.
    const tab = await context.newPage();
    await tab.goto(`/demo?widget=${w.id}`);
    await expect(hint(tab)).toBeVisible();
    const close = tab.locator(".ga-teaser-close");
    if (how.startsWith("a mouse")) await close.click();
    else {
      await tab.evaluate(() => {
        const own = document.body.appendChild(document.createElement("button"));
        own.id = "page-own";
        own.textContent = "The page's own button";
        own.focus();
      });
      // What assistive technology does when it activates the × without moving the focus there.
      await close.evaluate((x) => x.click());
    }
    await expect(hint(tab), how).toHaveCount(0);
    const where = () => tab.evaluate(() => (document.activeElement?.shadowRoot?.activeElement?.className ?? document.activeElement?.id) || document.activeElement?.tagName);
    expect(await where(), how).toBe(how.startsWith("a mouse") ? "BODY" : "page-own");
    for (const wait of [300, 1200]) {
      await tab.waitForTimeout(wait);
      await expect(hint(tab), `${how}: no greeting`).toHaveCount(0);
      expect(await where(), how).not.toContain("ga-launcher");
    }
    await tab.close();
  }
});

for (const [screen, viewport] of [
  ["desktop", { width: 1920, height: 1080 }],
  ["laptop", { width: 1366, height: 768 }],
])
  test(`the picture with text's rotating hint shows above the button, clear of a bar fixed at the page's bottom (${screen})`, async ({ page, request }) => {
    await page.setViewportSize(viewport);
    // A consent bar as sites have: across the bottom, its buttons in a centred column.
    await page.addInitScript(() =>
      document.addEventListener("DOMContentLoaded", () => {
        const bar = document.createElement("div");
        bar.id = "bar";
        bar.style.cssText = "position:fixed;left:0;right:0;bottom:0;z-index:100;background:#0b2545;color:#fff;padding:20px 24px;font:16px sans-serif";
        bar.innerHTML = '<div style="max-width:1184px;margin:0 auto;display:flex;align-items:center;gap:24px"><p style="margin:0;flex:1">This site uses cookies.</p><button>Settings</button><button>Accept</button></div>';
        document.body.append(bar);
      }),
    );
    const pictures = await buttonPictures(page);
    const w = await town.widget(request, {
      launcherStyle: "avatar-capsule",
      launcherSize: 64,
      launcherLabel: "Ask the town",
      iconUrl: pictures.still,
      teaserMode: "rotate",
      teaser: "Hello, I am the town's virtual assistant. How can I help you?",
      teaserDelay: 2,
    });
    await openPaused(page, w.id);
    const bar = await page.locator("#bar").boundingBox();
    for (const [run, line] of [
      [2000, "Hello, I am the town's virtual assistant. How can I help you?"],
      [4000, Q1],
    ]) {
      await page.clock.runFor(run);
      await expect(hintText(page)).toHaveText(line);
      const box = await hint(page).boundingBox();
      const button = await launcher(page).boundingBox();
      expect(box.y + box.height, line).toBeLessThanOrEqual(button.y);
      expect(box.y + box.height, line).toBeLessThanOrEqual(bar.y);
    }
  });

for (const position of ["bottom-right", "bottom-left"]) {
  test(`on a right-to-left page the picture with text keeps its picture in the corner, its hint above it, each text in its own direction (${position})`, async ({ page, request }) => {
    await page.addInitScript(() => document.addEventListener("DOMContentLoaded", () => document.documentElement.setAttribute("dir", "rtl")));
    const pictures = await buttonPictures(page);
    const w = await town.widget(request, { position, launcherStyle: "avatar-capsule", launcherLabel: "Ask the town?", iconUrl: pictures.still, teaser: "Hello, how can I help?", teaserDelay: 0 });
    await page.goto(`/demo?widget=${w.id}`);
    await expect(hint(page)).toBeVisible();
    await page.waitForTimeout(400);
    const width = page.viewportSize().width;
    const disc = await launcher(page).locator(".ga-look-img").boundingBox();
    const bubble = await hint(page).boundingBox();
    if (position === "bottom-right") {
      expect(Math.round(disc.x + disc.width)).toBe(width - 20);
      expect(Math.round(bubble.x + bubble.width)).toBe(width - 20);
    } else {
      expect(Math.round(disc.x)).toBe(20);
      expect(Math.round(bubble.x)).toBe(20);
    }
    expect(bubble.y + bubble.height).toBeLessThanOrEqual(disc.y);
    // The bubble follows the page (its × on the left), its English text runs left to right: the question mark last, on
    // the right; the button text too.
    await expect(hint(page)).toHaveCSS("direction", "rtl");
    for (const el of [page.locator(".ga-teaser-text"), launcher(page).locator(".ga-launcher-label")]) {
      const [first, last] = await el.evaluate((e) => {
        const walk = document.createTreeWalker(e, NodeFilter.SHOW_TEXT);
        const node = walk.nextNode();
        const at = (i) => {
          const r = document.createRange();
          r.setStart(node, i);
          r.setEnd(node, i + 1);
          return r.getBoundingClientRect().x;
        };
        return [at(0), at(node.data.length - 1)];
      });
      expect(last).toBeGreaterThan(first);
    }
  });
}

test("a picture that is not square shows whole inside the circle; a square one fills it", async ({ page, request }) => {
  const pictures = await buttonPictures(page);
  // A crest taller than wide (registered after: the later route answers first).
  await page.route("https://images.example.test/crest.svg", (route) =>
    route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 96"><path d="M0 0h80v60L40 96 0 60z" fill="#b8860b"/></svg>' }),
  );
  for (const [url, fit, size, preset, style = "avatar"] of [
    ["https://images.example.test/crest.svg", "contain", 72],
    ["https://images.example.test/crest.svg", "contain", 64],
    // The institutional button has a border of its own: the frame is its inside, square too.
    ["https://images.example.test/crest.svg", "contain", 72, "institutional"],
    ["https://images.example.test/crest.svg", "contain", 72, undefined, "avatar-capsule"],
    [pictures.still, "cover", 72],
  ]) {
    const w = await town.widget(request, {
      launcherStyle: style, launcherSize: size, iconUrl: url, ...(preset ? { preset } : {}), ...(style === "avatar-capsule" ? { launcherLabel: "Ask the town" } : {}),
    });
    await page.goto(`/demo?widget=${w.id}`);
    const img = launcher(page).locator("img");
    await expect(img).toHaveCSS("object-fit", fit);
    // The ring is a circle: the picture's frame is square, whatever the picture's proportions, inside the button.
    const frame = await img.boundingBox();
    const button = await launcher(page).boundingBox();
    expect(frame.width, `${size} ${preset}`).toBeCloseTo(frame.height, 1);
    expect(frame.width).toBeGreaterThanOrEqual(size - 4);
    expect(frame.y).toBeGreaterThanOrEqual(button.y);
    expect(frame.y + frame.height).toBeLessThanOrEqual(button.y + button.height + 0.5);
    if (fit === "contain") {
      // Its corners inside the circle within the ring: the drawn picture's diagonal is at most the inner circle's.
      const [w2, h2, clip] = await img.evaluate((i) => {
        const s = getComputedStyle(i);
        const edge = parseFloat(s.borderLeftWidth) + parseFloat(s.paddingLeft);
        const inner = i.clientWidth - 2 * parseFloat(s.paddingLeft);
        const r = i.naturalWidth / i.naturalHeight;
        // The picture's own clip: its content edge, rounded by its radius less its border and padding.
        const radius = s.borderTopLeftRadius.endsWith("%") ? (parseFloat(s.borderTopLeftRadius) / 100) * i.offsetWidth : parseFloat(s.borderTopLeftRadius);
        const clip = { half: inner / 2, round: Math.max(0, Math.min(radius, i.offsetWidth / 2) - edge) };
        return [...(r < 1 ? [inner * r, inner] : [inner, inner / r]), clip];
      });
      // As large as that allows: its corners on the inner circle.
      // (Within the institutional button's border the frame is 4 px smaller, the picture with it.)
      const inner = frame.width - 8;
      expect(Math.hypot(w2, h2)).toBeLessThanOrEqual(inner + 0.5);
      if (!preset) expect(Math.hypot(w2, h2)).toBeGreaterThanOrEqual(inner - 1);
      // Nothing of it cut: its corners inside its own clip as well.
      const straight = clip.half - clip.round;
      const out = Math.hypot(Math.max(0, w2 / 2 - straight), Math.max(0, h2 / 2 - straight)) - clip.round;
      expect(out, `${style} ${size} ${preset}: corners cut`).toBeLessThanOrEqual(0.5);
      // As drawn: the crest's pixels, and the colours at the frame's top middle 1 px (the ring) and 3 px in (white).
      const drawn = async () => {
        const shot = await page.screenshot({ clip: frame });
        return page.evaluate(async ([src, width]) => {
          const im = new Image();
          im.src = src;
          await im.decode();
          const cv = Object.assign(document.createElement("canvas"), { width: im.width, height: im.height });
          const cx = cv.getContext("2d");
          cx.drawImage(im, 0, 0);
          const d = cx.getImageData(0, 0, im.width, im.height).data;
          let n = 0;
          for (let k = 0; k < d.length; k += 4) if (d[k] > 150 && d[k] < 215 && d[k + 1] > 100 && d[k + 1] < 160 && d[k + 2] < 60) n++;
          const at = (y) => {
            const k = 4 * (Math.round(y * (im.width / width)) * im.width + Math.floor(im.width / 2));
            return [d[k], d[k + 1], d[k + 2]];
          };
          return { gold: n, ring: at(1), inside: at(3) };
        }, [`data:image/png;base64,${shot.toString("base64")}`, frame.width]);
      };
      const shown = await drawn();
      // Nothing cut: as many of the crest's pixels as with every rounding of the picture taken off.
      await img.evaluate((i) => (i.style.borderRadius = "0"));
      expect(shown.gold, `${style} ${size} ${preset}: pixels cut`).toBeGreaterThanOrEqual(0.99 * (await drawn()).gold);
      // On white within the ring in the accent colour: drawn by the button, or beside the text by a disc under the picture.
      const [bg, round, accent] = await launcher(page).evaluate((l, capsule) => {
        const s = getComputedStyle(l, capsule ? "::before" : null);
        return [s.backgroundColor, s.borderTopLeftRadius, (s.boxShadow.match(/rgb\((\d+), (\d+), (\d+)\)[^,]*inset/) || []).slice(1).map(Number)];
      }, style === "avatar-capsule");
      expect([bg, round, accent.length]).toEqual(["rgb(255, 255, 255)", "50%", 3]);
      for (const [k, v] of shown.ring.entries()) expect(Math.abs(v - accent[k]), `${style} ${preset}: the ring ${shown.ring}`).toBeLessThanOrEqual(24);
      for (const v of shown.inside) expect(v, `${style} ${preset}: white inside ${shown.inside}`).toBeGreaterThanOrEqual(240);
    }
  }
});

test("a picture's click and hover area is its visible circle: the corners of its square reach the page", async ({ page, request }) => {
  const pictures = await buttonPictures(page);
  const crest = "https://images.example.test/crest.svg";
  // A crest taller than wide (registered after: the later route answers first).
  await page.route(crest, (route) =>
    route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 96"><path d="M0 0h80v60L40 96 0 60z" fill="#b8860b"/></svg>' }),
  );
  /** What takes a click at a point: the widget's button, something else of the widget, or the page. */
  const at = (x, y) =>
    page.evaluate(([px, py]) => {
      const top = document.elementFromPoint(px, py);
      if (!top?.hasAttribute("data-m-ai-a")) return "page";
      return top.shadowRoot.elementFromPoint(px, py)?.closest(".ga-launcher") ? "button" : "widget";
    }, [x, y]);
  for (const [style, size, preset, url] of [
    ["avatar", 56],
    ["avatar", 64],
    ["avatar", 72],
    ["avatar", 64, "institutional"],
    ["avatar-capsule", 56],
    ["avatar-capsule", 64],
    ["avatar-capsule", 72],
    ["avatar-capsule", 64, "institutional"],
    // A square photo fills the circle: as before.
    ["avatar", 64, undefined, pictures.still],
  ]) {
    const what = `${style} ${size} ${preset ?? ""} ${url ? "photo" : "crest"}`;
    const w = await town.widget(request, {
      launcherStyle: style, launcherSize: size, launcherLabel: "Ask the town", iconUrl: url ?? crest, teaser: "Hello, how can I help?", teaserDelay: 120, teaserOnHover: true, ...(preset ? { preset } : {}),
    });
    await page.goto(`/demo?widget=${w.id}`);
    const img = launcher(page).locator("img");
    await expect(img).toHaveCSS("object-fit", url ? "cover" : "contain");
    await page.mouse.move(5, 5);
    const r = await img.boundingBox();
    const [cx, cy] = [r.x + r.width / 2, r.y + r.height / 2];
    // The square's corners, 3 px in, are outside the circle: the page's (beside the text, the two outer corners; the
    // inner ones are the gap to the text, the button's own as before).
    const corners = [
      [r.x + 3, r.y + 3],
      [r.x + r.width - 3, r.y + 3],
      [r.x + 3, r.y + r.height - 3],
      [r.x + r.width - 3, r.y + r.height - 3],
    ].filter(([x]) => style === "avatar" || x > cx);
    for (const [x, y] of corners) expect(await at(x, y), `${what}: corner ${Math.round(x)},${Math.round(y)}`).toBe("page");
    // Just inside the ring, on its four sides: the button.
    const inside = r.width / 2 - 3;
    for (const [x, y] of [[cx, cy - inside], [cx, cy + inside], [cx - inside, cy], [cx + inside, cy]])
      expect(await at(x, y), `${what}: inside the ring at ${Math.round(x)},${Math.round(y)}`).toBe("button");
    // The pointer resting on a corner shows no greeting; inside the circle it does.
    await page.mouse.move(corners[0][0], corners[0][1]);
    await page.waitForTimeout(400);
    await expect(hint(page), `${what}: no greeting at a corner`).toHaveCount(0);
    await page.mouse.move(cx, cy - inside);
    await expect(hint(page), `${what}: the greeting inside the circle`).toBeVisible();
  }
});

test("the console: the help under the button text and the hint message follow the style and the mode; the preview follows the corner", async ({ page, request }) => {
  await town.widget(request, { launcherStyle: "avatar-capsule", launcherLabel: "Ask the town" }, { name: "Console capsule e2e" });
  await signIn(page);
  await openPage(page, "widgets");
  await page.locator("tr", { hasText: "Console capsule e2e" }).getByRole("button", { name: "Edit" }).click();
  const form = page.locator("dialog[open]").last();
  const style = form.getByLabel("Button style");
  const shape = form.locator("label", { hasText: /^Button shape/ });
  const labelHelp = form.locator("label", { hasText: /^Button text/ }).locator(".hint");
  await expect(labelHelp).toContainText("Shown in a bubble beside the picture");
  await expect(shape).toBeHidden();
  await style.selectOption("avatar");
  await expect(labelHelp).toContainText("names the button for screen readers");
  await expect(shape).toBeHidden();
  await style.selectOption("pill");
  await expect(labelHelp).toContainText("Shown next to the icon");
  await expect(shape).toBeVisible();
  const hintHelp = form.locator("label", { hasText: /^Hint message/ }).locator(".hint");
  await expect(hintHelp).toContainText("once per visit, e.g.");
  await form.getByLabel("How the hint shows").selectOption("rotate");
  await expect(hintHelp).toContainText("The first line of the rotating hint, before the suggested questions");
  await form.getByLabel("Show the hint message on hover").check();
  await expect(hintHelp).toContainText("and the message shown while the pointer is on the button");
  await form.getByLabel("How the hint shows").selectOption("");
  await expect(hintHelp).toContainText("and while the pointer is on the button");
  // The preview of the picture with text: its text on the page's side of the picture, in either corner.
  await style.selectOption("avatar-capsule");
  const preview = form.locator(".wl-launcher.avatar-capsule");
  const order = () => preview.evaluate((b) => b.querySelector(".wl-disc").getBoundingClientRect().x < b.querySelector(".wl-words").getBoundingClientRect().x);
  expect(await order()).toBe(false);
  await form.getByRole("combobox", { name: /^Position\b/ }).selectOption("bottom-left");
  expect(await order()).toBe(true);
});
