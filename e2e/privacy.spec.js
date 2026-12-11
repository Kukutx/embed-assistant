import { allowConsoleError, expect, expectAccessible, openPage, seed, signIn, test } from "./helpers.js";

// Acknowledgement of the privacy notice before the first question (1.0.43), on a widget of its own
// so the other tests keep the seeded widget as it is.
const ORIGIN = `http://localhost:${process.env.E2E_PORT ?? 8788}`;
const NOTICE = `${ORIGIN}/privacy-notice`;

async function widgetWith(request, theme) {
  const headers = { authorization: `Bearer ${seed().adminKey}` };
  const [assistant] = await (await request.get("/v1/admin/assistants", { headers })).json();
  const created = await request.post("/v1/admin/widgets", { headers, data: { name: "Privacy test", assistantId: assistant.id, allowedOrigins: [ORIGIN], theme } });
  expect(created.status()).toBe(201);
  const { widget } = await created.json();
  return { widget, headers, remove: () => request.delete(`/v1/admin/widgets/${widget.id}`, { headers }) };
}

test("the seeded widget asks for no acknowledgement", async ({ page }) => {
  await page.goto(`/demo?widget=${seed().widgetId}`);
  await page.getByRole("button", { name: "Virtual assistant" }).click();
  await expect(page.getByRole("textbox").last()).toBeVisible();
  await expect(page.locator(".ga-ack")).toBeHidden();
});

test("asks the visitor to acknowledge the privacy notice before the first question, once", async ({ page, request }) => {
  const { widget, headers, remove } = await widgetWith(request, { privacyUrl: NOTICE, privacyAck: { enabled: true } });
  try {
    await page.goto(`/demo?widget=${widget.id}`);
    await page.getByRole("button", { name: "Virtual assistant" }).click();
    // Named by its title; the button is not described by the whole text again.
    const block = page.getByRole("group", { name: "Privacy notice", exact: true });
    await expect(block).toBeVisible();
    await expect(block.getByRole("button", { name: "I have read" })).not.toHaveAttribute("aria-describedby", /./);
    await expect(block.getByRole("link", { name: /privacy notice/ })).toHaveAttribute("href", NOTICE);
    // The AI notice stays outside it.
    await expect(page.locator(".ga-disclaimer")).toBeAttached();
    await expectAccessible(page);

    // Sent before acknowledging: nothing is asked, the focus goes to the button.
    const input = page.getByRole("textbox").last();
    await input.fill("How do I add the assistant to my website?");
    await input.press("Enter");
    const button = block.getByRole("button", { name: "I have read" });
    await expect(button).toBeFocused();
    await expect(page.locator(".ga-msg-user")).toHaveCount(0);

    // With the keyboard.
    await page.keyboard.press("Enter");
    await expect(block).toBeHidden();
    await expect(input).toBeFocused();
    await expect(input).toHaveValue("How do I add the assistant to my website?");
    await input.press("Enter");
    await expect(page.locator(".ga-msg-assistant").last()).toContainText(/script/i, { timeout: 15_000 });

    // Recorded on the conversation, with its time.
    const id = await page.evaluate((w) => localStorage.getItem(`m-ai-a:${w}:conversation`), widget.id);
    const list = await (await request.get("/v1/admin/conversations", { headers })).json();
    expect(list.items.find((c) => c.id === id).privacyAcknowledgedAt).toMatch(/^\d{4}-/);

    // Remembered: not asked again after a reload, nor for a new conversation.
    await page.reload();
    await page.getByRole("button", { name: "Virtual assistant" }).click();
    await expect(page.locator(".ga-msg-assistant").last()).toContainText(/script/i);
    await expect(page.locator(".ga-ack")).toBeHidden();
  } finally {
    await remove();
  }
});

test("a notice as long as allowed, on a 320 × 480 screen: the text scrolls in its block, the button stays in the panel", async ({ page, request }) => {
  // 500 characters (the longest text the API takes) in Japanese, whose wide letters make the most lines.
  const long = ("[プライバシーポリシー]を読みました。" + "個人情報は質問への回答とサービスの改善のためにのみ利用され、法令に基づく場合を除き第三者に提供されません。".repeat(10)).slice(0, 500);
  const { widget, remove } = await widgetWith(request, { privacyUrl: NOTICE, privacyAck: { enabled: true, texts: { ja: long } } });
  try {
    await page.setViewportSize({ width: 320, height: 480 });
    await page.goto(`/demo?widget=${widget.id}&locale=ja`);
    await page.getByRole("button", { name: "バーチャルアシスタント" }).click();
    const block = page.locator(".ga-ack");
    await expect(block).toBeVisible();
    const inView = async (el) => {
      const box = await el.boundingBox();
      return !!box && box.y >= 0 && box.y + box.height <= 480;
    };
    // The button and the input box are on screen; the text scrolls inside the block to its last line.
    expect(await inView(block.getByRole("button"))).toBe(true);
    expect(await inView(page.getByRole("textbox").last())).toBe(true);
    const text = block.locator(".ga-ack-text");
    expect(await text.evaluate((el) => el.scrollHeight > el.clientHeight && getComputedStyle(el).overflowY === "auto")).toBe(true);
    await text.evaluate((el) => (el.scrollTop = el.scrollHeight));
    expect(await text.evaluate((el) => Math.abs(el.scrollHeight - el.clientHeight - el.scrollTop) < 2)).toBe(true);
    await block.getByRole("button").click();
    await expect(block).toBeHidden();
  } finally {
    await remove();
  }
});

test("the console switches it on, with a text per language", async ({ page, request }) => {
  const { widget, headers, remove } = await widgetWith(request, { privacyUrl: NOTICE });
  try {
    await signIn(page);
    await openPage(page, "widgets");
    await page.locator("tr", { hasText: "Privacy test" }).getByRole("button", { name: "Edit" }).click();
    // The edit dialog by name: after the save, the readiness check of the widget may open in its place.
    const dialog = page.getByRole("dialog", { name: "Edit Privacy test" });
    const toggle = dialog.getByLabel("Ask visitors to confirm they have read the privacy notice");
    await expect(toggle).not.toBeChecked();
    await expect(dialog.getByRole("button", { name: "Add a language", exact: true })).toBeHidden();
    // The notice address is optional until the acknowledgement is on.
    const address = dialog.getByRole("textbox", { name: /^Privacy notice/ });
    await expect(address).toHaveAccessibleName(/^Privacy notice \(optional\)/);
    await expect(address).toHaveAttribute("aria-required", "false");
    await toggle.check();
    await expect(address).toHaveAccessibleName(/^Privacy notice(?! \(optional\))/);
    await expect(address).toHaveAttribute("aria-required", "true");
    // Switched on without the notice address: the address is marked, with what to do, in one line.
    allowConsoleError(page, /status of 400 .*\/v1\/admin\/widgets\/wgt_\w+$/);
    await address.fill("");
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(dialog.getByRole("alert")).toHaveText("To ask visitors to confirm they have read the privacy notice, enter its address.");
    await expect(address).toHaveAttribute("aria-invalid", "true");
    await expect(address).toBeFocused();
    await address.fill(NOTICE);
    await dialog.getByRole("button", { name: "Add a language", exact: true }).click();
    // The language alone, as every text per language: a region is dropped when the field is left.
    const language = dialog.getByLabel("Language", { exact: true });
    await language.fill("en-GB");
    await language.blur();
    await expect(language).toHaveValue("en");
    const text = dialog.getByLabel("Text", { exact: true });
    // A link that is not a web page is refused, in one line that names the field.
    allowConsoleError(page, /status of 400 .*\/v1\/admin\/widgets\/wgt_\w+$/);
    await text.fill("I have read the [privacy notice](javascript:alert(1)).");
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(dialog.getByRole("alert")).toHaveText("Text (en): only web addresses starting with https:// or http:// are accepted.");
    await expect(text).toHaveAttribute("aria-invalid", "true");
    // Two rows of the same language (en-US is en too): refused under the row, nothing saved, the dialog stays. Saved
    // from another language's tab, the main texts' tab is shown with the row, focused (not the text marked before).
    await dialog.getByRole("button", { name: "Add a language", exact: true }).click();
    const second = dialog.getByLabel("Language", { exact: true }).last();
    await second.fill("en-US");
    await dialog.getByLabel("Text", { exact: true }).last().fill("Another text");
    const group = dialog.getByRole("group", { name: "Texts for visitors" });
    await group.getByRole("button", { name: "+ Add a language" }).click();
    await group.locator(".lang-add").getByRole("button").first().click();
    await expect(second).toBeHidden();
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(group.getByRole("tab").first()).toHaveAttribute("aria-selected", "true");
    await expect(second).toHaveValue("en");
    await expect(second).toHaveAttribute("aria-invalid", "true");
    await expect(second).toHaveAccessibleDescription("en is listed twice: keep it once.");
    await expect(second).toBeFocused();
    await expect(dialog.getByLabel("Text", { exact: true }).first()).toHaveAttribute("aria-invalid", "true");
    expect((await (await request.get(`/v1/admin/widgets/${widget.id}`, { headers })).json()).theme.privacyAck?.enabled).not.toBe(true);
    await dialog.getByLabel("Text", { exact: true }).first().fill("I have read the [privacy notice] and the [terms of use](https://www.example.org/terms).");
    await dialog.getByRole("button", { name: "Remove language" }).last().click();
    await dialog.getByLabel("Ask again after (days)").fill("180");
    // After the save, the widget's readiness check, which opens when the widget is not ready yet.
    let checked = page.waitForResponse((r) => r.url().includes(`/v1/admin/widgets/${widget.id}/readiness`));
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(dialog).toBeHidden();
    await checked;
    const readiness = page.getByRole("dialog", { name: /^Readiness of / });
    if (await readiness.count()) await readiness.getByRole("button", { name: "Close" }).first().click();
    await expect(page.locator("dialog[open]")).toHaveCount(0);
    const saved = await (await request.get(`/v1/admin/widgets/${widget.id}`, { headers })).json();
    expect(saved.theme.privacyAck).toEqual({ enabled: true, texts: { en: "I have read the [privacy notice] and the [terms of use](https://www.example.org/terms)." }, reaskDays: 180 });

    // What else waits for it (1.0.46): off until the data protection officer decides, then saved as ticked.
    await page.locator("tr", { hasText: "Privacy test" }).getByRole("button", { name: "Edit" }).click();
    const also = dialog.getByRole("group", { name: "Also ask before" });
    await expect(also.getByLabel("A new conversation")).not.toBeChecked();
    await expect(also.getByLabel("A search")).not.toBeChecked();
    await also.getByLabel("A search").check();
    checked = page.waitForResponse((r) => r.url().includes(`/v1/admin/widgets/${widget.id}/readiness`));
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(dialog).toBeHidden();
    await checked;
    if (await readiness.count()) await readiness.getByRole("button", { name: "Close" }).first().click();
    expect((await (await request.get(`/v1/admin/widgets/${widget.id}`, { headers })).json()).theme.privacyAck.alsoBefore).toEqual(["search"]);
    await page.locator("tr", { hasText: "Privacy test" }).getByRole("button", { name: "Edit" }).click();
    await expect(dialog.getByRole("group", { name: "Also ask before" }).getByLabel("A search")).toBeChecked();
  } finally {
    await remove();
  }
});

test("a search in the Help tab waits for the acknowledgement, says why, and runs once given with the focus in the search box", async ({ page, request }) => {
  const { widget, headers, remove } = await widgetWith(request, { privacyUrl: NOTICE, privacyAck: { enabled: true, alsoBefore: ["search"] } });
  try {
    expect((await request.patch(`/v1/admin/widgets/${widget.id}`, { headers, data: { features: { helpCenter: true } } })).status()).toBe(200);
    await page.goto(`/demo?widget=${widget.id}`);
    await page.getByRole("button", { name: "Virtual assistant" }).click();
    await page.locator(".ga-tabs").getByRole("button", { name: "Help" }).click();
    const box = page.locator(".ga-help").getByRole("searchbox", { name: "Search for help" });
    await box.fill("website");
    // The browser logs the refused search; the Help tab handles it.
    allowConsoleError(page, /status of 428 .*\/v1\/help\/articles/);
    await box.press("Enter");
    const block = page.getByRole("group", { name: "Privacy notice", exact: true });
    await expect(block).toBeVisible();
    await expect(page.locator(".ga-help").getByText("Your search runs once you confirm that you have read the privacy notice.", { exact: true })).toBeVisible();
    await expect(page.locator(".ga-sr[aria-live]")).toHaveText("Your search runs once you confirm that you have read the privacy notice.");
    await expect(block.getByRole("button", { name: "I have read" })).toBeFocused();
    await expect(page.locator(".ga-help-row")).toHaveCount(0);
    await expectAccessible(page);

    await page.keyboard.press("Enter");
    await expect(block).toBeHidden();
    await expect(page.locator(".ga-help-row").first()).toContainText(/website/i);
    await expect(box).toBeFocused();
    await expect(box).toHaveValue("website");
  } finally {
    await remove();
  }
});

test.describe("on a touch screen", () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 393, height: 727 } });

  test("the chat inline in a page, partly in view: «I have read» tapped in the Help tab moves the focus into it without scrolling the page", async ({ page, request }) => {
    const { widget, headers, remove } = await widgetWith(request, { privacyUrl: NOTICE, privacyAck: { enabled: true, alsoBefore: ["search"] } });
    try {
      expect((await request.patch(`/v1/admin/widgets/${widget.id}`, { headers, data: { features: { helpCenter: true } } })).status()).toBe(200);
      // A page of the site with the chat in its content (data-target), under 300 px of the page's own and taller than what is left.
      const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Help</title></head><body style="margin:0"><div style="height:300px">Municipality of Esempio</div><main id="help" style="height:700px"></main><div style="height:2000px">More of the page</div><script src="/widget/loader.js" data-widget-id="${widget.id}" data-target="#help"></script></body></html>`;
      await page.route("**/inline-help", (route) => route.fulfill({ contentType: "text/html", body: html }));
      await page.goto("/inline-help");
      allowConsoleError(page, /status of 428 .*\/v1\/help\/articles/);
      await page.locator(".ga-tabs").getByRole("button", { name: "Help" }).tap();
      const box = page.locator(".ga-help").getByRole("searchbox", { name: "Search for help" });
      await box.fill("website");
      await box.press("Enter");
      const button = page.getByRole("group", { name: "Privacy notice", exact: true }).getByRole("button", { name: "I have read" });
      await expect(button).toBeFocused();
      await page.evaluate(() => scrollTo(0, 0));
      expect(await button.evaluate((el) => el.getBoundingClientRect().bottom <= innerHeight)).toBe(true);
      expect(await page.locator(".ga-body").evaluate((el) => el.getBoundingClientRect().bottom > innerHeight)).toBe(true);

      await button.tap();
      await expect(page.locator(".ga-help-row").first()).toContainText(/website/i);
      await expect(page.locator(".ga-body")).toBeFocused();
      expect(await page.evaluate(() => scrollY)).toBe(0);
    } finally {
      await remove();
    }
  });
});

test("a file sent before the acknowledgement waits in the tray while the notice is asked for", async ({ page, request }) => {
  const { widget, headers, remove } = await widgetWith(request, { privacyUrl: NOTICE });
  try {
    expect((await request.patch(`/v1/admin/widgets/${widget.id}`, { headers, data: { features: { attachments: true } } })).status()).toBe(200);
    // The built-in answers read no files: the chat is told they are taken, so it offers to attach one.
    await page.route(`**/v1/widgets/${widget.id}/config`, async (route) => {
      const res = await route.fetch();
      const cfg = await res.json();
      await route.fulfill({ response: res, json: { ...cfg, features: { ...cfg.features, files: true } } });
    });
    await page.goto(`/demo?widget=${widget.id}`);
    await page.getByRole("button", { name: "Virtual assistant" }).click();
    const input = page.getByRole("textbox").last();
    await expect(input).toBeVisible();
    // Switched on after the chat read its settings: they say nothing of it, so only the server can ask.
    const on = await request.patch(`/v1/admin/widgets/${widget.id}`, { headers, data: { theme: { ...widget.theme, privacyUrl: NOTICE, privacyAck: { enabled: true } } } });
    expect(on.status()).toBe(200);
    await page.locator("input[type=file]").setInputFiles({ name: "form.txt", mimeType: "text/plain", buffer: Buffer.from("Name: Mario Rossi") });
    await expect(page.locator(".ga-tray-item")).toHaveCount(1);
    await input.fill("Is my form complete?");
    // The browser logs the refused upload; the chat handles it.
    allowConsoleError(page, /status of 428 .*\/v1\/conversations\/conv_\w+\/attachments/);
    const uploads = [];
    page.on("response", (r) => r.url().includes("/attachments") && uploads.push(r.status()));
    await input.press("Enter");
    const block = page.getByRole("group", { name: "Privacy notice", exact: true });
    await expect(block).toBeVisible();
    await expect(block.getByRole("button", { name: "I have read" })).toBeFocused();
    // The server refused the file before storing it; it waits in the tray, without an error, with the question.
    expect(uploads).toEqual([428]);
    await expect(page.locator(".ga-tray-item")).toHaveCount(1);
    await expect(page.locator(".ga-tray-error")).toHaveCount(0);
    await expect(input).toHaveValue("Is my form complete?");
    await expect(page.locator(".ga-msg-user")).toHaveCount(0);
    await expectAccessible(page);
  } finally {
    await remove();
  }
});
