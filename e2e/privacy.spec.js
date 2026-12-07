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
  await expect(page.locator(".ea-ack")).toBeHidden();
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
    await expect(page.locator(".ea-disclaimer")).toBeAttached();
    await expectAccessible(page);

    // Sent before acknowledging: nothing is asked, the focus goes to the button.
    const input = page.getByRole("textbox").last();
    await input.fill("How do I add the assistant to my website?");
    await input.press("Enter");
    const button = block.getByRole("button", { name: "I have read" });
    await expect(button).toBeFocused();
    await expect(page.locator(".ea-msg-user")).toHaveCount(0);

    // With the keyboard.
    await page.keyboard.press("Enter");
    await expect(block).toBeHidden();
    await expect(input).toBeFocused();
    await expect(input).toHaveValue("How do I add the assistant to my website?");
    await input.press("Enter");
    await expect(page.locator(".ea-msg-assistant").last()).toContainText(/script/i, { timeout: 15_000 });

    // Recorded on the conversation, with its time.
    const id = await page.evaluate((w) => localStorage.getItem(`embed-assistant:${w}:conversation`), widget.id);
    const list = await (await request.get("/v1/admin/conversations", { headers })).json();
    expect(list.items.find((c) => c.id === id).privacyAcknowledgedAt).toMatch(/^\d{4}-/);

    // Remembered: not asked again after a reload, nor for a new conversation.
    await page.reload();
    await page.getByRole("button", { name: "Virtual assistant" }).click();
    await expect(page.locator(".ea-msg-assistant").last()).toContainText(/script/i);
    await expect(page.locator(".ea-ack")).toBeHidden();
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
    await expect(dialog.getByRole("button", { name: "Add a language" })).toBeHidden();
    await toggle.check();
    await dialog.getByRole("button", { name: "Add a language" }).click();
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
    await text.fill("I have read the [privacy notice] and the [terms of use](https://www.example.org/terms).");
    // Two rows of the same language (en-US is en too): refused under the row, nothing saved, the dialog stays.
    await dialog.getByRole("button", { name: "Add a language" }).click();
    const second = dialog.getByLabel("Language", { exact: true }).last();
    await second.fill("en-US");
    await dialog.getByLabel("Text", { exact: true }).last().fill("Another text");
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(second).toHaveValue("en");
    await expect(second).toHaveAttribute("aria-invalid", "true");
    await expect(second).toHaveAccessibleDescription("en is listed twice: keep it once.");
    await expect(second).toBeFocused();
    expect((await (await request.get(`/v1/admin/widgets/${widget.id}`, { headers })).json()).theme.privacyAck?.enabled).not.toBe(true);
    await dialog.getByRole("button", { name: "Remove language" }).last().click();
    await dialog.getByLabel("Ask again after (days)").fill("180");
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(dialog).toBeHidden();
    const saved = await (await request.get(`/v1/admin/widgets/${widget.id}`, { headers })).json();
    expect(saved.theme.privacyAck).toEqual({ enabled: true, texts: { en: "I have read the [privacy notice] and the [terms of use](https://www.example.org/terms)." }, reaskDays: 180 });
  } finally {
    await remove();
  }
});
