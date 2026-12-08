import { allowConsoleError, expect, expectAccessible, openPage, seed, signIn, signInAs, test, withTestDatabase } from "./helpers.js";

// Pausing a widget from the console (1.0.44), as an administrator does during an incident, and what a
// visitor meets meanwhile on a page that embeds it with the real loader.

/** A widget of its own (the seeded one stays as the other tests expect it), with a notice and a link. */
async function pausableWidget(request, baseURL, name) {
  const headers = { authorization: `Bearer ${seed().adminKey}` };
  const widgets = await (await request.get("/v1/admin/widgets", { headers })).json();
  const assistantId = widgets.find((w) => w.id === seed().widgetId).assistantId;
  const res = await request.post("/v1/admin/widgets", {
    headers,
    data: {
      assistantId,
      name,
      allowedOrigins: [new URL(baseURL).origin],
      theme: { notice: "The office is closed for maintenance until 18:00.", links: [{ label: "Contact the office", url: "https://www.example.com/contact" }] },
    },
  });
  expect(res.status(), await res.text()).toBe(201);
  return (await res.json()).widget.id;
}

/** A visitor's page in a fresh browser context (nothing cached), with the widget embedded. */
async function visitor(browser, widgetId) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(`/demo?widget=${widgetId}`);
  return { page, close: () => context.close() };
}

const launcher = (page) => page.locator(".ea-launcher");
/** The paused text's focus ring: none when the panel was opened with the mouse, the widget's own from the keyboard. */
const ring = (page) => page.locator("#ea-paused-text").evaluate((el) => getComputedStyle(el).outlineStyle);

/** A visitor's question in a new conversation of `widgetId`, as the widget asks it; waits until its run has ended. */
async function askAndWait(page, widgetId, question, anonymousId) {
  return page.evaluate(
    async ([widgetId, question, anonymousId]) => {
      const post = (path, body, token) =>
        fetch(path, { method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) }).then((r) => r.json());
      const { token } = await post("/v1/sessions", { widgetId, anonymousId });
      const conv = await post("/v1/conversations", {}, token);
      const { run } = await post(`/v1/conversations/${conv.id}/runs`, { content: question }, token);
      for (let i = 0; i < 100; i++) {
        const r = await fetch(`/v1/runs/${run.id}`, { headers: { authorization: `Bearer ${token}` } }).then((x) => x.json());
        if (r.status !== "queued" && r.status !== "running") break;
        await new Promise((ok) => setTimeout(ok, 100));
      }
      return run.id;
    },
    [widgetId, question, anonymousId],
  );
}
const pausedText = "The assistant is paused for now. Please try again later.";

test("pauses and resumes a widget from the console: the chat hidden, then a notice, then back", async ({ page, browser, request, baseURL }) => {
  const name = "Pause test widget";
  const widgetId = await pausableWidget(request, baseURL, name);

  // A visitor already has the chat open while it runs.
  const early = await visitor(browser, widgetId);
  await launcher(early.page).click();
  const input = early.page.getByRole("textbox").last();
  await expect(input).toBeVisible();

  // Pause it from the Widgets list: hide the chat, the default.
  await signIn(page);
  await openPage(page, "widgets");
  const row = page.locator("tr", { hasText: name });
  await row.getByRole("button", { name: "Pause" }).click();
  const dialog = page.getByRole("dialog", { name: `Pause ${name}` });
  await expect(dialog).toContainText("new questions are refused at once");
  await expect(dialog.getByRole("radio", { name: /Hide the chat/ })).toBeChecked();
  await dialog.getByRole("button", { name: "Pause" }).click();
  await expect(row.locator(".badge.warn")).toHaveText("Paused");
  // The badge says "Paused" once; the text goes on with since when and by whom.
  await expect(row.locator(".badge.warn + .muted")).toHaveText(/^since .+ by .+\. Visitors see no chat button\.$/);
  await expect(row.getByRole("button", { name: "Resume" })).toBeVisible();

  // The chat already open: the next question gets the paused screen, the question stays in the box.
  await input.fill("When is the office open?");
  await input.press("Enter");
  await expect(early.page.locator("#ea-paused-text")).toHaveText(pausedText);
  await expect(early.page.locator(".ea-footer")).toBeHidden();
  await early.close();

  // A page loaded now: no button.
  const hidden = await visitor(browser, widgetId);
  await expect(hidden.page.locator("[data-embed-assistant]")).toBeAttached();
  await hidden.page.waitForFunction(() => window.EmbedAssistant?.version);
  await hidden.page.waitForTimeout(500);
  await expect(launcher(hidden.page)).toBeHidden();
  // Opened from the page's own link: the paused screen, with the notice and the link.
  await hidden.page.evaluate(() => window.EmbedAssistant.open());
  await expect(hidden.page.locator("#ea-paused-text")).toHaveText(pausedText);
  await expect(hidden.page.locator(".ea-paused")).toContainText("closed for maintenance until 18:00");
  await expect(hidden.page.getByRole("link", { name: /Contact the office/ })).toBeVisible();
  await hidden.close();

  // The overview says so.
  await openPage(page, "overview");
  await expect(page.locator(".attention")).toContainText(`Widget paused: ${name}`);
  // The readiness check too, as advice nobody confirms.
  await page.goto(`/admin/#/widgets?readiness=${widgetId}`);
  const advice = page.locator('dialog[open] section.readiness [data-check="paused"]');
  await expect(advice).toContainText("The chat is not paused");
  await expect(advice).toContainText("Visitors see no chat button. Questions are refused until it is resumed");
  await expect(advice.getByRole("button", { name: /Confirm/ })).toHaveCount(0);
  await page.keyboard.press("Escape");

  // Resume from the list, then pause again showing a notice.
  await openPage(page, "widgets");
  await row.getByRole("button", { name: "Resume" }).click();
  await page.getByRole("dialog", { name: "Please confirm" }).getByRole("button", { name: "Resume" }).click();
  await expect(row.locator(".badge.warn")).toHaveCount(0);
  await row.getByRole("button", { name: "Pause" }).click();
  await dialog.getByRole("radio", { name: /Show a notice instead/ }).check();
  await dialog.getByRole("button", { name: "Pause" }).click();
  await expect(row).toContainText("Visitors see that the chat is paused");

  // The button stays; the chat says it is paused, with nothing to ask.
  const notice = await visitor(browser, widgetId);
  await expect(launcher(notice.page)).toBeVisible();
  await launcher(notice.page).click();
  await expect(notice.page.locator("#ea-paused-text")).toHaveText(pausedText);
  await expect(notice.page.getByRole("link", { name: /Contact the office/ })).toBeVisible();
  await expect(notice.page.locator(".ea-footer")).toBeHidden();
  await expectAccessible(notice.page);
  // The text takes the focus at a desktop open: no ring after a click, the widget's ring from the keyboard.
  await expect(notice.page.locator("#ea-paused-text")).toBeFocused();
  expect(await ring(notice.page)).toBe("none");
  await notice.page.evaluate(() => window.EmbedAssistant.close());
  await launcher(notice.page).focus();
  await notice.page.keyboard.press("Enter");
  await expect(notice.page.locator("#ea-paused-text")).toBeFocused();
  expect(await ring(notice.page)).toBe("solid");
  await notice.close();

  // Resume from the widget's own form: the chat answers again.
  await row.getByRole("button", { name: "Edit" }).click();
  const form = page.getByRole("dialog", { name: `Edit ${name}` });
  const status = form.locator(".pause-box");
  await expect(status).toContainText("Paused since");
  // What visitors see changes there without resuming.
  await status.getByRole("button", { name: "Change what visitors see" }).click();
  // Paused already: the dialog is about what visitors see, without what pausing does.
  const change = page.getByRole("dialog", { name: "Change what visitors see" });
  await expect(change).not.toContainText("new questions are refused at once");
  await expect(change.getByRole("radio", { name: /Show a notice instead/ })).toBeChecked();
  await change.getByRole("radio", { name: /Hide the chat/ }).check();
  await change.getByRole("button", { name: "Save" }).click();
  await expect(status).toContainText("Visitors see no chat button.");
  await expect(row).toContainText("Visitors see no chat button.");
  await form.getByRole("button", { name: "Resume" }).click();
  await page.getByRole("dialog", { name: "Please confirm" }).getByRole("button", { name: "Resume" }).click();
  await expect(status).toContainText("The chat is running.");
  await expect(status.getByRole("button", { name: "Pause" })).toBeVisible();
  await expect(row.locator(".badge.warn")).toHaveCount(0);

  const back = await visitor(browser, widgetId);
  await launcher(back.page).click();
  const ask = back.page.getByRole("textbox").last();
  await ask.fill("How do I add the assistant to my website?");
  await ask.press("Enter");
  await expect(back.page.locator(".ea-msg-assistant").last()).toContainText(/script/i, { timeout: 15_000 });
  await back.close();
});

test("a form opened before another administrator resumed the widget does not pause it again", async ({ page, browser, request, baseURL }) => {
  const name = "Pause two administrators";
  const widgetId = await pausableWidget(request, baseURL, name);
  const headers = { authorization: `Bearer ${seed().adminKey}` };
  const pause = async () => expect((await request.post(`/v1/admin/widgets/${widgetId}/pause`, { headers, data: { mode: "notice" } })).status()).toBe(200);
  const stored = async () => (await (await request.get(`/v1/admin/widgets/${widgetId}`, { headers })).json()).paused;
  await pause();

  // The first administrator opens the widget while it is paused.
  await signIn(page);
  await openPage(page, "widgets");
  const row = page.locator("tr", { hasText: name });
  await row.getByRole("button", { name: "Edit" }).click();
  const status = page.getByRole("dialog", { name: `Edit ${name}` }).locator(".pause-box");
  await expect(status).toContainText("Paused since");

  // A second administrator, in another browser, resumes it from the list.
  const other = await browser.newContext();
  const second = await other.newPage();
  await signInAs(second, "admin");
  await openPage(second, "widgets");
  await second.locator("tr", { hasText: name }).getByRole("button", { name: "Resume" }).click();
  await second.getByRole("dialog", { name: "Please confirm" }).getByRole("button", { name: "Resume" }).click();
  await expect(second.locator("tr", { hasText: name }).locator(".badge.warn")).toHaveCount(0);
  await other.close();

  // The first one's form, as it was: changing what visitors see says who resumed it and when, and pauses nothing.
  await status.getByRole("button", { name: "Change what visitors see" }).click();
  await expect(status.locator(".notice").first()).toHaveText(/^admin-.*@example\.com resumed this widget on .+, so it is not paused any more: nothing was changed\.$/);
  await expect(status.locator(".notice").first()).toBeFocused();
  await expect(status).toContainText("The chat is running.");
  await expect(page.getByRole("dialog", { name: "Change what visitors see" })).toHaveCount(0);
  await expect(row.locator(".badge.warn")).toHaveCount(0);
  expect(await stored()).toBeNull();

  // Resumed while the dialog is open: the server refuses to pause it again (whilePaused), the form says so.
  allowConsoleError(page, /status of 409 \(Conflict\).*\/pause$/);
  await pause();
  await page.keyboard.press("Escape");
  await openPage(page, "widgets");
  await row.getByRole("button", { name: "Edit" }).click();
  await status.getByRole("button", { name: "Change what visitors see" }).click();
  const change = page.locator("dialog[open]").last();
  await change.getByRole("radio", { name: /Hide the chat/ }).check();
  expect((await request.post(`/v1/admin/widgets/${widgetId}/resume`, { headers })).status()).toBe(200);
  await change.getByRole("button", { name: "Save" }).click();
  await expect(status.locator(".notice").first()).toContainText("resumed this widget on");
  await expect(status).toContainText("The chat is running.");
  expect(await stored()).toBeNull();
});

test("an answer stopped by a pause reads as such in Conversations, not as an error or as stopped by the visitor", async ({ page, request, baseURL }) => {
  const widgetId = await pausableWidget(request, baseURL, "Pause conversation widget");
  const question = "Is the registry office open on Saturdays?";
  await signIn(page);
  // A visitor's question, answered (the test server answers from the sources).
  const runId = await askAndWait(page, widgetId, question, "e2e-pause-stopped-visitor-0001");
  // As a pause leaves a question whose answer had begun (this server has no model to stop half-way).
  await withTestDatabase(async (sql) => {
    await sql`UPDATE runs SET status = 'cancelled', error_code = 'widget_paused', error_message = 'widget paused' WHERE id = ${runId}`;
    await sql`UPDATE messages SET status = 'cancelled' WHERE id = (SELECT assistant_message_id FROM runs WHERE id = ${runId})`;
  });
  await openPage(page, "conversations");
  await page.getByRole("button", { name: question }).first().click();
  const transcript = page.locator("dialog[open]").last();
  await expect(transcript.locator(".msg .badge.warn")).toHaveText("stopped by the pause");
  await transcript.getByRole("button", { name: "Details" }).click();
  const details = page.getByRole("dialog", { name: "Answer details" });
  await expect(details).toContainText("Stopped because the widget was paused: after the pause no AI model was asked and no tool was run.");
  await expect(details.locator(".notice.error")).toHaveCount(0);
});

test("a question stopped before its answer began says so on the visitor's message in Conversations, with its details", async ({ page, request, baseURL }) => {
  const widgetId = await pausableWidget(request, baseURL, "Pause queued question widget");
  await signIn(page);
  const paused = "When does the registry office open on Mondays?";
  const stopped = "Can I pay the waste tax online?";
  const runs = [await askAndWait(page, widgetId, paused, "e2e-pause-queued-visitor-0001"), await askAndWait(page, widgetId, stopped, "e2e-pause-queued-visitor-0002")];
  // As a pause, and the visitor's Stop, leave a question still waiting for a place: no answer begun.
  await withTestDatabase(async (sql) => {
    for (const [id, code] of [[runs[0], "widget_paused"], [runs[1], "cancelled"]]) {
      const [{ answer }] = await sql`SELECT assistant_message_id AS answer FROM runs WHERE id = ${id}`;
      await sql`UPDATE runs SET status = 'cancelled', error_code = ${code}, error_message = ${code}, assistant_message_id = NULL WHERE id = ${id}`;
      await sql`DELETE FROM messages WHERE id = ${answer}`;
    }
  });
  await openPage(page, "conversations");
  await page.getByRole("button", { name: paused }).first().click();
  const transcript = page.locator("dialog[open]").last();
  await expect(transcript.locator(".msg")).toHaveCount(1);
  await expect(transcript.locator(".msg .who")).toContainText("Visitor");
  await expect(transcript.locator(".msg .badge.warn")).toHaveText("stopped by the pause");
  await transcript.getByRole("button", { name: "Details" }).click();
  await expect(page.getByRole("dialog", { name: "Answer details" })).toContainText("Stopped because the widget was paused: after the pause no AI model was asked and no tool was run.");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  // Stopped by the visitor while it waited: the same, as stopped.
  await page.getByRole("button", { name: stopped }).first().click();
  const other = page.locator("dialog[open]").last();
  await expect(other.locator(".msg .badge.warn")).toHaveText("stopped");
  await expect(other.getByRole("button", { name: "Details" })).toBeVisible();
});
