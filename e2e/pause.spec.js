import { allowConsoleError, expect, expectAccessible, openPage, seed, signIn, signInAs, test, withTestDatabase } from "./helpers.js";

// Pausing a widget from the console (1.0.45), as an administrator does during an incident, and what a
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

const launcher = (page) => page.locator(".ga-launcher");
/** The paused text's outline while it has the focus: none, it is a text and not a control (1.0.46). */
const ring = (page) => page.locator("#ga-paused-text").evaluate((el) => getComputedStyle(el).outlineStyle);

/** A visitor's question in a new conversation of `widgetId`, as the widget asks it; waits until it is answered. */
async function askAndWait(page, widgetId, question, anonymousId) {
  return page.evaluate(
    async ([widgetId, question, anonymousId]) => {
      const post = (path, body, token) =>
        fetch(path, { method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) }).then((r) => r.json());
      const { token } = await post("/v1/sessions", { widgetId, anonymousId });
      const conv = await post("/v1/conversations", {}, token);
      const { run } = await post(`/v1/conversations/${conv.id}/runs`, { content: question }, token);
      // Only an answered run: the callers rewrite it, which an executor still running it could overwrite.
      let status = "";
      for (let i = 0; i < 100; i++) {
        ({ status } = await fetch(`/v1/runs/${run.id}`, { headers: { authorization: `Bearer ${token}` } }).then((x) => x.json()));
        if (status === "completed") return run.id;
        if (status !== "queued" && status !== "running") break;
        await new Promise((ok) => setTimeout(ok, 100));
      }
      throw new Error(`run ${run.id} did not complete in 10 s: ${status}`);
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
  // An answer the model is writing finishes, unless it then needs a tool (the server stops it there).
  await expect(dialog).toContainText("(an answer already being written finishes, unless it then needs a tool)");
  await expect(dialog.getByRole("radio", { name: /Hide the chat/ })).toBeChecked();
  await dialog.getByRole("button", { name: "Pause" }).click();
  await expect(row.locator(".badge.warn")).toHaveText("Paused");
  // The badge says "Paused" once; the text goes on with since when and by whom.
  await expect(row.locator(".badge.warn + .muted")).toHaveText(/^since .+ by .+\. Visitors see no chat button\.$/);
  await expect(row.getByRole("button", { name: "Resume" })).toBeVisible();

  // The chat already open: the next question gets the paused screen, the question stays in the box.
  await input.fill("When is the office open?");
  await input.press("Enter");
  await expect(early.page.locator("#ga-paused-text")).toHaveText(pausedText);
  await expect(early.page.locator(".ga-footer")).toBeHidden();
  await early.close();

  // A page loaded now: no button.
  const hidden = await visitor(browser, widgetId);
  await expect(hidden.page.locator("[data-m-ai-a]")).toBeAttached();
  await hidden.page.waitForFunction(() => window.MAiA?.version);
  await hidden.page.waitForTimeout(500);
  await expect(launcher(hidden.page)).toBeHidden();
  // Opened from the page's own link: the paused screen, with the notice and the link.
  await hidden.page.evaluate(() => window.MAiA.open());
  await expect(hidden.page.locator("#ga-paused-text")).toHaveText(pausedText);
  await expect(hidden.page.locator(".ga-paused")).toContainText("closed for maintenance until 18:00");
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
  await expect(notice.page.locator("#ga-paused-text")).toHaveText(pausedText);
  await expect(notice.page.getByRole("link", { name: /Contact the office/ })).toBeVisible();
  await expect(notice.page.locator(".ga-footer")).toBeHidden();
  await expectAccessible(notice.page);
  // The text takes the focus at a desktop open, so it is read first; no ring, after a click or from the keyboard alike.
  await expect(notice.page.locator("#ga-paused-text")).toBeFocused();
  expect(await ring(notice.page)).toBe("none");
  await notice.page.evaluate(() => window.MAiA.close());
  await launcher(notice.page).focus();
  await notice.page.keyboard.press("Enter");
  await expect(notice.page.locator("#ga-paused-text")).toBeFocused();
  expect(await ring(notice.page)).toBe("none");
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
  // A pause refuses new questions at once; it does not cut every answer off.
  await expect(status).toContainText("The chat is running. Pause it to refuse new questions at once, for example during an incident.");
  await expect(status.getByRole("button", { name: "Pause" })).toBeVisible();
  await expect(row.locator(".badge.warn")).toHaveCount(0);

  const back = await visitor(browser, widgetId);
  await launcher(back.page).click();
  const ask = back.page.getByRole("textbox").last();
  await ask.fill("How do I add the assistant to my website?");
  await ask.press("Enter");
  await expect(back.page.locator(".ga-msg-assistant").last()).toContainText(/script/i, { timeout: 15_000 });
  await back.close();
});

/**
 * Widgets of their own for a test, on the seeded widget's assistant: `make(name, theme, texts)` gives the id;
 * `paused(id)`, the pause as stored; `remove()`.
 */
async function ownWidgets(request, baseURL) {
  const headers = { authorization: `Bearer ${seed().adminKey}` };
  const widgets = await (await request.get("/v1/admin/widgets", { headers })).json();
  const assistantId = widgets.find((w) => w.id === seed().widgetId).assistantId;
  const ids = [];
  return {
    make: async (name, theme = {}, texts = {}) => {
      const res = await request.post("/v1/admin/widgets", { headers, data: { assistantId, name, allowedOrigins: [new URL(baseURL).origin], theme, texts } });
      expect(res.status(), await res.text()).toBe(201);
      const id = (await res.json()).widget.id;
      ids.push(id);
      return id;
    },
    paused: async (id) => (await (await request.get(`/v1/admin/widgets/${id}`, { headers })).json()).paused,
    remove: async () => {
      for (const id of ids) await request.delete(`/v1/admin/widgets/${id}`, { headers });
    },
  };
}
/** The row of the widget with this name on the page shown. */
const widgetRow = (page, name) => page.locator("section.page:not(.pending) tr", { has: page.locator("strong", { hasText: new RegExp(`^${name}$`) }) });

test("after Pause or Resume the keyboard stays on the widget's toggle, in the list and in the form", async ({ page, request, baseURL }) => {
  const own = await ownWidgets(request, baseURL);
  // Named for this run: a widget an earlier run could not remove does not get in the way.
  const name = `Pause keyboard widget ${Date.now() % 100000}`;
  await own.make(name);
  try {
    await signIn(page);
    await openPage(page, "widgets");
    // Paused from the list with the keyboard: the focus goes to the row's Resume, not to the page title.
    await widgetRow(page, name).getByRole("button", { name: "Pause" }).focus();
    await page.keyboard.press("Enter");
    await page.getByRole("dialog", { name: `Pause ${name}` }).getByRole("button", { name: "Pause" }).click();
    await expect(widgetRow(page, name).getByRole("button", { name: "Resume" })).toBeFocused();
    // Resumed: back to its Pause.
    await page.keyboard.press("Enter");
    await page.getByRole("dialog", { name: "Please confirm" }).getByRole("button", { name: "Resume" }).click();
    await expect(widgetRow(page, name).getByRole("button", { name: "Pause" })).toBeFocused();

    // In the form: Pause and Resume hand the focus to the button that takes their place.
    await widgetRow(page, name).getByRole("button", { name: "Edit" }).click();
    const box = page.getByRole("dialog", { name: `Edit ${name}` }).locator(".pause-box");
    await box.getByRole("button", { name: "Pause" }).focus();
    await page.keyboard.press("Enter");
    await page.getByRole("dialog", { name: `Pause ${name}` }).getByRole("button", { name: "Pause" }).click();
    await expect(box.getByRole("button", { name: "Resume" })).toBeFocused();
    // Changing what visitors see redraws the box: the focus stays on that button, not on Resume.
    const change = box.getByRole("button", { name: "Change what visitors see" });
    await change.focus();
    await page.keyboard.press("Enter");
    const visitorsDialog = page.getByRole("dialog", { name: "Change what visitors see" });
    await visitorsDialog.getByRole("radio", { name: /Show a notice instead/ }).check();
    await visitorsDialog.getByRole("button", { name: "Save" }).click();
    await expect(box).toContainText("Visitors see only that the chat is paused");
    await expect(change).toBeFocused();
    await box.getByRole("button", { name: "Resume" }).focus();
    await page.keyboard.press("Enter");
    await page.getByRole("dialog", { name: "Please confirm" }).getByRole("button", { name: "Resume" }).click();
    await expect(box.getByRole("button", { name: "Pause" })).toBeFocused();
  } finally {
    await own.remove();
  }
});

test("the pause dialog promises what every visitor reads, names the languages that alone see a notice, and pauses before leading to the notice", async ({ page, request, baseURL, browser }) => {
  const own = await ownWidgets(request, baseURL);
  // Named for this run: widgets an earlier run could not remove do not get in the way.
  const stamp = Date.now() % 100000;
  const bare = `Pause bare widget ${stamp}`;
  const linked = `Pause links widget ${stamp}`;
  const italian = `Pause Italian notice widget ${stamp}`;
  const bareId = await own.make(bare);
  await own.make(linked, { links: [{ label: "Contact the office", url: "https://www.example.com/contact" }] });
  // A notice only in the Italian texts: visitors in other languages read none.
  const italianId = await own.make(italian, {}, { it: { notice: "Ufficio chiuso: chiamate lo 0123 456789." } });
  try {
    await signIn(page);
    await openPage(page, "widgets");
    const noticeChoice = (dialog) => dialog.locator("label.choice", { hasText: "Show a notice instead" });
    const addNotice = (dialog, name = "Pause and add a notice") => dialog.getByRole("button", { name });
    const stays = "It stays visible after you resume too: remove it when you are done.";

    // Links in the main texts: the dialog promises the links. The way to a notice is inside the notice option only.
    await widgetRow(page, linked).getByRole("button", { name: "Pause" }).click();
    let dialog = page.getByRole("dialog", { name: `Pause ${linked}` });
    await expect(noticeChoice(dialog)).toContainText("The chat says it is paused and shows the widget's links, so visitors know where else to get help.");
    await expect(addNotice(dialog)).toBeHidden();
    await dialog.getByRole("radio", { name: /Show a notice instead/ }).check();
    await expect(addNotice(dialog)).toBeVisible();
    // Until the notice is saved, the links are what visitors read besides the pause.
    await expect(dialog.locator(".choice-more")).toContainText("Until it is saved, visitors read that the chat is paused, with the widget's links.");
    await dialog.getByRole("radio", { name: /Hide the chat/ }).check();
    await expect(addNotice(dialog)).toBeHidden();
    await dialog.getByRole("button", { name: "Cancel" }).click();

    // A notice only in Italian: every visitor is promised none, and the Italian ones are named.
    await widgetRow(page, italian).getByRole("button", { name: "Pause" }).click();
    dialog = page.getByRole("dialog", { name: `Pause ${italian}` });
    await expect(noticeChoice(dialog)).toContainText(
      "The chat says it is paused and to try again later: the main texts have no notice or links telling visitors where else to get help. Only visitors who use the chat in Italian see a notice.",
    );
    await dialog.getByRole("radio", { name: /Show a notice instead/ }).check();
    await expect(dialog.locator(".choice-more")).toContainText("Until it is saved, the other visitors read only that the chat is paused.");
    await expectAccessible(page, { include: "dialog" });
    // On a small phone (320 px with text at 130 %: 246 px), the options and the button stay inside the dialog.
    const size = page.viewportSize();
    await page.setViewportSize({ width: 246, height: 700 });
    expect(
      await addNotice(dialog).evaluate((button) => {
        const body = button.closest(".dlg-body");
        return { body: body.scrollWidth - body.clientWidth, button: button.getBoundingClientRect().right <= button.closest(".choice-box").getBoundingClientRect().right - 12 };
      }),
    ).toEqual({ body: 0, button: true });
    await page.setViewportSize(size);
    // Pause and add a notice: paused at once with the notice, then the form on its Notice field.
    await addNotice(dialog).click();
    const italianForm = page.getByRole("dialog", { name: `Edit ${italian}` });
    await expect(italianForm.locator('input[name="theme.notice"]')).toBeFocused();
    await expect(italianForm.getByText(stays)).toBeVisible();
    expect((await own.paused(italianId))?.mode).toBe("notice");
    await italianForm.getByRole("button", { name: "Close" }).click();
    await expect(widgetRow(page, italian).locator(".badge.warn + .muted")).toHaveText(
      /^since .+\. Visitors see that the chat is paused: the main texts have no notice or links\. Only visitors who use the chat in Italian see a notice\.$/,
    );

    // Neither, from the form's own Pause: the same, in that form.
    await widgetRow(page, bare).getByRole("button", { name: "Edit" }).click();
    const form = page.getByRole("dialog", { name: `Edit ${bare}` });
    await expect(form.getByText(stays)).toBeHidden();
    const box = form.locator(".pause-box");
    await box.getByRole("button", { name: "Pause" }).click();
    dialog = page.getByRole("dialog", { name: `Pause ${bare}` });
    await expect(noticeChoice(dialog)).toContainText("The chat only says it is paused and to try again later: this widget has no notice or links telling visitors where else to get help.");
    await dialog.getByRole("radio", { name: /Show a notice instead/ }).check();
    await expect(dialog.locator(".choice-more")).toContainText("Until it is saved, visitors read only that the chat is paused.");
    await addNotice(dialog).click();
    await expect(form.locator('input[name="theme.notice"]')).toBeFocused();
    await expect(form.getByText(stays)).toBeVisible();
    await expect(box).toContainText("Visitors see only that the chat is paused: the widget has no notice or links.");
    expect((await own.paused(bareId))?.mode).toBe("notice");
    // Paused with the chat hidden, "Add a notice" shows the notice instead, then leads to it.
    await box.getByRole("button", { name: "Change what visitors see" }).click();
    dialog = page.getByRole("dialog", { name: "Change what visitors see" });
    await dialog.getByRole("radio", { name: /Hide the chat/ }).check();
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(box).toContainText("Visitors see no chat button.");
    await box.getByRole("button", { name: "Change what visitors see" }).click();
    await dialog.getByRole("radio", { name: /Show a notice instead/ }).check();
    await addNotice(dialog, "Add a notice").click();
    await expect(form.locator('input[name="theme.notice"]')).toBeFocused();
    await expect(box).toContainText("Visitors see only that the chat is paused: the widget has no notice or links.");
    expect((await own.paused(bareId))?.mode).toBe("notice");

    // In Italian and Chinese the language is named in the console's language, as a word of the sentence, and the main
    // texts by the name of their tab ("Testi principali", "主要文字").
    for (const [lang, line] of [
      ["it", "I visitatori vedono che la chat è sospesa: i testi principali non hanno un avviso né link. Solo chi usa la chat in italiano vede un avviso."],
      ["zh", "访客会看到聊天已暂停：主要文字没有公告或链接。只有使用意大利语聊天的访客会看到公告。"],
    ]) {
      const context = await browser.newContext();
      try {
        const other = await context.newPage();
        await signIn(other, { lang });
        await openPage(other, "widgets");
        await expect(widgetRow(other, italian).locator(".badge.warn + .muted")).toContainText(line);
      } finally {
        await context.close();
      }
    }
  } finally {
    await own.remove();
  }
});

test("the Resume confirmation shows a notice that stays on the start screen, and where to remove it in the list and in the form; nothing for a widget without one", async ({ page, request, baseURL }) => {
  const own = await ownWidgets(request, baseURL);
  const headers = { authorization: `Bearer ${seed().adminKey}` };
  // Named for this run: widgets an earlier run could not remove do not get in the way.
  const stamp = Date.now() % 100000;
  const noticed = `Resume notice widget ${stamp}`;
  const italian = `Resume Italian notice widget ${stamp}`;
  const bare = `Resume bare widget ${stamp}`;
  // Quotes and markup in a notice are text: shown as written, never as HTML.
  const noticedId = await own.make(noticed, { notice: 'The «Registry» office is <b>closed</b> for "maintenance" until Monday at 9:00; for urgent certificates write to the office.' });
  const italianId = await own.make(italian, {}, { it: { notice: "Ufficio chiuso per manutenzione fino a lunedì." } });
  const ids = [noticedId, italianId, await own.make(bare)];
  try {
    // The notice is the start screen's, whatever the pause shows: paused here with the chat hidden.
    for (const id of ids) expect((await request.post(`/v1/admin/widgets/${id}/pause`, { headers, data: { mode: "hide" } })).status()).toBe(200);
    await signIn(page);
    await openPage(page, "widgets");
    const confirm = page.getByRole("dialog", { name: "Please confirm" });
    // The question as before, alone in its paragraph; what stays, under it.
    const question = confirm.locator(".confirm > p");
    const stays = confirm.locator(".notice-stays");
    const ask = (name) => `Resume "${name}"? Visitors can ask the assistant again at once; pages show the chat again within a minute.`;
    // Cut at its last whole word within 80 characters, without the semicolon it ends on.
    const shown = 'The «Registry» office is <b>closed</b> for "maintenance" until Monday at 9:00…';
    /** The notice in its box as text (no element made of its markup), with the lead above it and where to remove it. */
    const expectNotice = async (where) => {
      await expect(stays.locator("strong")).toHaveText("This notice stays after resuming too, on the start screen:");
      expect(await stays.locator(".tool-text").evaluate((el) => [el.textContent, el.childElementCount])).toEqual([shown, 0]);
      await expect(stays.locator("p")).toHaveText(where);
      // Read with the question when the dialog opens.
      expect((await confirm.getAttribute("aria-describedby")).split(" ")).toContain(await stays.getAttribute("id"));
    };

    // In the list: Edit is in the row.
    await widgetRow(page, noticed).getByRole("button", { name: "Resume" }).click();
    await expect(question).toHaveText(ask(noticed));
    await expectNotice("If it is no longer needed, remove it with Edit.");
    await confirm.getByRole("button", { name: "Cancel" }).click();
    // A notice only in a language's texts: those visitors are named, without a box.
    await widgetRow(page, italian).getByRole("button", { name: "Resume" }).click();
    await expect(question).toHaveText(ask(italian));
    await expect(stays.locator("strong")).toHaveText("The notice for visitors who use the chat in Italian stays after resuming too, on the start screen.");
    await expect(stays.locator(".tool-text")).toHaveCount(0);
    await expect(stays.locator("p")).toHaveText("If it is no longer needed, remove it with Edit.");
    await confirm.getByRole("button", { name: "Cancel" }).click();
    // No notice: the question alone, as before.
    await widgetRow(page, bare).getByRole("button", { name: "Resume" }).click();
    await expect(question).toHaveText(ask(bare));
    await expect(stays).toHaveCount(0);
    await confirm.getByRole("button", { name: "Cancel" }).click();

    // In the form: the field by the label it has there, on the main texts or in the language's tab.
    await widgetRow(page, italian).getByRole("button", { name: "Edit" }).click();
    let form = page.getByRole("dialog", { name: `Edit ${italian}` });
    await form.locator(".pause-box").getByRole("button", { name: "Resume" }).click();
    await expect(stays.locator("p")).toHaveText("If it is no longer needed, remove it from the Notice field in that language's tab of this form.");
    await confirm.getByRole("button", { name: "Cancel" }).click();
    await form.getByRole("button", { name: "Close" }).click();
    await widgetRow(page, noticed).getByRole("button", { name: "Edit" }).click();
    form = page.getByRole("dialog", { name: `Edit ${noticed}` });
    // The field the sentence names, by the label the form gives it.
    await expect(form.locator('[data-label="Notice"]').first()).toBeAttached();
    const box = form.locator(".pause-box");
    await box.getByRole("button", { name: "Resume" }).click();
    await expect(question).toHaveText(ask(noticed));
    await expectNotice("If it is no longer needed, remove it from the Notice field of this form.");
    await confirm.getByRole("button", { name: "Resume" }).click();
    await expect(box.getByRole("button", { name: "Pause" })).toBeVisible();
    expect(await own.paused(noticedId)).toBeFalsy();
  } finally {
    await own.remove();
  }
});

test("the Resume confirmation cuts a long notice at a whole word only when that keeps half of it, never inside an emoji or after punctuation, and names the languages whose own notice stays too", async ({ page, request, baseURL, browser }) => {
  const own = await ownWidgets(request, baseURL);
  const headers = { authorization: `Bearer ${seed().adminKey}` };
  const stamp = Date.now() % 100000;
  const early = `Resume early space widget ${stamp}`;
  const emoji = `Resume emoji widget ${stamp}`;
  const both = `Resume main and Italian notice widget ${stamp}`;
  const two = `Resume two languages notice widget ${stamp}`;
  const stop = `Resume full stop widget ${stamp}`;
  const single = `Resume one language notice widget ${stamp}`;
  const ids = [
    // The only space within 80 characters is the sixth: cut there, the box would say "Info:…".
    await own.make(early, { notice: "Info: https://www.example.com/services/registry/certificates/online-certificates-issued-today and more" }),
    // No space at all, and the 80th character is the first half of an emoji.
    await own.make(emoji, { notice: `${"办".repeat(79)}😀${"办".repeat(20)}` }),
    // Italian visitors read their own notice, not the main one: both stay.
    await own.make(both, { notice: "Office closed for the strike." }, { it: { notice: "Ufficio chiuso per lo sciopero." } }),
    await own.make(two, {}, { it: { notice: "Ufficio chiuso." }, zh: { notice: "办公室关闭。" } }),
    // The last whole word within 80 characters ends a sentence: "Monday…", not "Monday.…".
    await own.make(stop, { notice: "The registry office is closed today for the strike and reopens on Monday. Certificates can be requested online." }),
    await own.make(single, {}, { it: { notice: "Ufficio chiuso." } }),
  ];
  try {
    for (const id of ids) expect((await request.post(`/v1/admin/widgets/${id}/pause`, { headers, data: { mode: "hide" } })).status()).toBe(200);
    await signIn(page);
    await openPage(page, "widgets");
    const confirm = page.getByRole("dialog", { name: "Please confirm" });
    const stays = confirm.locator(".notice-stays");
    const box = stays.locator(".tool-text");
    const resume = async (name) => {
      await widgetRow(page, name).getByRole("button", { name: "Resume" }).click();
      await expect(stays).toBeVisible();
    };

    await resume(early);
    await expect(box).toHaveText("Info: https://www.example.com/services/registry/certificates/online-certificates…");
    await confirm.getByRole("button", { name: "Cancel" }).click();
    await resume(emoji);
    expect(await box.textContent()).toBe(`${"办".repeat(79)}…`);
    await confirm.getByRole("button", { name: "Cancel" }).click();
    await resume(stop);
    await expect(box).toHaveText("The registry office is closed today for the strike and reopens on Monday…");
    await confirm.getByRole("button", { name: "Cancel" }).click();

    await resume(both);
    await expect(box).toHaveText("Office closed for the strike.");
    await expect(stays.locator("p")).toHaveText(["The notice for visitors who use the chat in Italian stays too.", "If they are no longer needed, remove them with Edit."]);
    await confirm.getByRole("button", { name: "Cancel" }).click();
    await resume(two);
    await expect(box).toHaveCount(0);
    await expect(stays.locator("strong")).toHaveText(/^The notices for visitors who use the chat in (Italian and Chinese|Chinese and Italian) stay after resuming too, on the start screen\.$/);
    await expect(stays.locator("p")).toHaveText("If they are no longer needed, remove them with Edit.");
    await confirm.getByRole("button", { name: "Cancel" }).click();

    // In the form: every field that has one.
    for (const [name, where] of [
      [both, "If they are no longer needed, remove them from the Notice field of this form and from the one in that language's tab."],
      [two, "If they are no longer needed, remove them from the Notice field in each of those languages' tabs of this form."],
    ]) {
      await widgetRow(page, name).getByRole("button", { name: "Edit" }).click();
      const form = page.getByRole("dialog", { name: `Edit ${name}` });
      await form.locator(".pause-box").getByRole("button", { name: "Resume" }).click();
      await expect(stays.locator("p").last()).toHaveText(where);
      await confirm.getByRole("button", { name: "Cancel" }).click();
      await form.getByRole("button", { name: "Close" }).click();
    }

    // In Chinese, whose plural rules always pick the plural text: one wording that fits one language's tab or several.
    const context = await browser.newContext();
    try {
      const zh = await context.newPage();
      await signIn(zh, { lang: "zh" });
      await openPage(zh, "widgets");
      for (const [name, where] of [
        [both, "如不再需要，请在本表单的“公告”字段和相应语言标签页的“公告”字段中删除。"],
        [single, "如不再需要，请在本表单中相应语言标签页的“公告”字段中删除。"],
      ]) {
        await widgetRow(zh, name).getByRole("button", { name: "编辑" }).click();
        await zh.locator("dialog[open] .pause-box").getByRole("button", { name: "恢复" }).click();
        const zhConfirm = zh.getByRole("dialog", { name: "请确认" });
        await expect(zhConfirm.locator(".notice-stays p").last()).toHaveText(where);
        await zhConfirm.getByRole("button", { name: "取消" }).click();
        await zh.locator("dialog[open]").getByRole("button", { name: "关闭" }).first().click();
        await expect(zh.locator("dialog[open]")).toHaveCount(0);
      }
    } finally {
      await context.close();
    }
  } finally {
    await own.remove();
  }
});

test("the Resume confirmation counts only notices, cuts a notice only past 80 characters and at a space only from the 40th, and wraps a long address inside its box on a narrow screen", async ({ page, request, baseURL }) => {
  const own = await ownWidgets(request, baseURL);
  const headers = { authorization: `Bearer ${seed().adminKey}` };
  const stamp = Date.now() % 100000;
  const W = {
    // Italian texts without a notice: nothing stays.
    other: [`Resume other texts widget ${stamp}`, {}, { it: { subtitle: "Ciao", intro: "Benvenuti." } }],
    // The last space within 80 characters is the 41st character (index 40): cut there; one earlier: cut at 80.
    at40: [`Resume space at 40 widget ${stamp}`, { notice: `${"a".repeat(40)} ${"b".repeat(60)}` }],
    at39: [`Resume space at 39 widget ${stamp}`, { notice: `${"a".repeat(39)} ${"b".repeat(61)}` }],
    // 80 characters are shown whole; 81 are cut.
    len80: [`Resume 80 characters widget ${stamp}`, { notice: "y".repeat(80) }],
    len81: [`Resume 81 characters widget ${stamp}`, { notice: "y".repeat(81) }],
    // A web address no browser breaks by itself (letters and dots only).
    address: [`Resume address widget ${stamp}`, { notice: "Write to www.registryofficecertificates.example.com.onlinerequests.todayandtomorrow.info" }],
  };
  const ids = [];
  for (const [name, theme, texts] of Object.values(W)) ids.push(await own.make(name, theme, texts));
  try {
    for (const id of ids) expect((await request.post(`/v1/admin/widgets/${id}/pause`, { headers, data: { mode: "hide" } })).status()).toBe(200);
    await signIn(page);
    await openPage(page, "widgets");
    const confirm = page.getByRole("dialog", { name: "Please confirm" });
    const box = confirm.locator(".notice-stays .tool-text");
    const resume = async (key) => {
      await widgetRow(page, W[key][0]).getByRole("button", { name: "Resume" }).click();
      await expect(confirm.locator(".confirm > p")).toHaveText(`Resume "${W[key][0]}"? Visitors can ask the assistant again at once; pages show the chat again within a minute.`);
    };
    const cancel = () => confirm.getByRole("button", { name: "Cancel" }).click();

    await resume("other");
    await expect(confirm.locator(".notice-stays")).toHaveCount(0);
    await cancel();
    for (const [key, shown] of [
      ["at40", `${"a".repeat(40)}…`],
      ["at39", `${"a".repeat(39)} ${"b".repeat(40)}…`],
      ["len80", "y".repeat(80)],
      ["len81", `${"y".repeat(80)}…`],
    ]) {
      await resume(key);
      expect(await box.textContent()).toBe(shown);
      await cancel();
    }

    // A phone held upright: the address wraps inside the box, and nothing runs past the dialog's edge.
    await page.setViewportSize({ width: 360, height: 740 });
    await resume("address");
    await expect(box).toBeVisible();
    expect(await box.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    expect(await confirm.evaluate((d) => d.scrollWidth <= d.clientWidth)).toBe(true);
    await cancel();
  } finally {
    await own.remove();
  }
});

test("paused during a conversation: the conversation stays readable, the paused text, notice and link in the input's place (1.0.46)", async ({ browser, request, baseURL }) => {
  const widgetId = await pausableWidget(request, baseURL, "Pause mid-conversation widget");
  const headers = { authorization: `Bearer ${seed().adminKey}` };
  const v = await visitor(browser, widgetId);
  await launcher(v.page).click();
  const input = v.page.getByRole("textbox").last();
  await input.fill("How do I add the assistant to my website?");
  await input.press("Enter");
  await expect(v.page.locator(".ga-msg-assistant").last()).toContainText(/script/i, { timeout: 15_000 });
  // Paused by an administrator; the visitor asks again from the keyboard.
  expect((await request.post(`/v1/admin/widgets/${widgetId}/pause`, { headers, data: { mode: "notice" } })).status()).toBe(200);
  await input.fill("When is the office open?");
  await input.press("Enter");
  await expect(v.page.locator("#ga-paused-text")).toHaveText(pausedText);
  // The exchange before the pause stays, then the question marked as not sent, the paused text, notice and link under
  // them; nothing to ask.
  await expect(v.page.locator(".ga-msg-user")).toHaveText([/How do I add the assistant to my website\?/, /When is the office open\?[\s\S]*Not sent/]);
  await expect(v.page.locator(".ga-msg-assistant").first()).toContainText(/script/i);
  const under = v.page.locator(".ga-body > .ga-paused-under");
  await expect(under).toContainText("closed for maintenance until 18:00");
  await expect(under.getByRole("link", { name: /Contact the office/ })).toBeVisible();
  await expect(v.page.locator(".ga-footer")).toBeHidden();
  // The focus left the input for the text, which shows no ring.
  await expect(v.page.locator("#ga-paused-text")).toBeFocused();
  expect(await ring(v.page)).toBe("none");
  await expectAccessible(v.page);
  // Its text waits in the hidden box for the resume (app.test.ts follows it back).
  await expect(v.page.locator(".ga-input")).toHaveValue("When is the office open?");
  await v.close();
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

  // Resumed before the save and paused again before the form reads it back: the form shows that pause, as it is.
  await pause();
  await page.keyboard.press("Escape");
  await openPage(page, "widgets");
  await row.getByRole("button", { name: "Edit" }).click();
  await status.getByRole("button", { name: "Change what visitors see" }).click();
  await change.getByRole("radio", { name: /Hide the chat/ }).check();
  // The save meets the moment it was not paused (409 not_paused); by the next read it is paused again.
  await page.route(`**/v1/admin/widgets/${widgetId}/pause`, (route) =>
    route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: { code: "conflict", message: "the widget is not paused: someone resumed it meanwhile", details: { reason: "not_paused" } } }) }),
  );
  await change.getByRole("button", { name: "Save" }).click();
  await expect(status.locator(".notice").first()).toHaveText("This widget was resumed and paused again meanwhile, so your change was not saved: this is how it is paused now.");
  await expect(status.locator(".notice").first()).toBeFocused();
  await expect(status).toContainText("Paused since");
  await expect(status).toContainText("Visitors see that the chat is paused, with the widget's notice and links.");
  await page.unroute(`**/v1/admin/widgets/${widgetId}/pause`);
  expect((await stored()).mode).toBe("notice");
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

test("a question stopped or failed before its answer began says so on the visitor's message in Conversations, with its details; a complete answer shows no state", async ({ page, request, baseURL }) => {
  const widgetId = await pausableWidget(request, baseURL, "Pause queued question widget");
  await signIn(page);
  const paused = "When does the registry office open on Mondays?";
  const stopped = "Can I pay the waste tax online?";
  const failed = "Can I renew my identity card online?";
  const answered = "Where is the registry office?";
  const runs = [];
  for (const [i, q] of [paused, stopped, failed, answered].entries()) runs.push(await askAndWait(page, widgetId, q, `e2e-pause-queued-visitor-000${i + 1}`));
  // As a pause, the visitor's Stop and a failure leave a question still waiting for a place: no answer begun.
  await withTestDatabase(async (sql) => {
    for (const [id, status, code, message] of [
      [runs[0], "cancelled", "widget_paused", "widget paused"],
      [runs[1], "cancelled", "cancelled", "cancelled"],
      [runs[2], "failed", "internal_error", "retrieval failed"],
    ]) {
      const [{ answer }] = await sql`SELECT assistant_message_id AS answer FROM runs WHERE id = ${id}`;
      await sql`UPDATE runs SET status = ${status}, error_code = ${code}, error_message = ${message}, assistant_message_id = NULL WHERE id = ${id}`;
      await sql`DELETE FROM messages WHERE id = ${answer}`;
    }
  });
  await openPage(page, "conversations");
  const open = async (question) => {
    await page.getByRole("button", { name: question }).first().click();
    return page.locator("dialog[open]").last();
  };
  const details = page.getByRole("dialog", { name: "Answer details" });
  const closeBoth = async () => {
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
  };
  const transcript = await open(paused);
  await expect(transcript.locator(".msg")).toHaveCount(1);
  await expect(transcript.locator(".msg .who")).toContainText("Visitor");
  await expect(transcript.locator(".msg .badge.warn")).toHaveText("stopped by the pause");
  await transcript.getByRole("button", { name: "Details" }).click();
  await expect(details).toContainText("Stopped because the widget was paused: after the pause no AI model was asked and no tool was run.");
  await closeBoth();
  // Stopped by the visitor while it waited: the same, as stopped; its details say so plainly, not as an error.
  const other = await open(stopped);
  await expect(other.locator(".msg .badge.warn")).toHaveText("stopped");
  await other.getByRole("button", { name: "Details" }).click();
  await expect(details.getByRole("status").filter({ hasText: "Stopped by the visitor, or because a person on the team took over the conversation." })).toBeVisible();
  await expect(details.getByRole("alert")).toHaveCount(0);
  await closeBoth();
  // Failed before its answer began: an error on the visitor's message, with the error in its details.
  const third = await open(failed);
  await expect(third.locator(".msg")).toHaveCount(1);
  await expect(third.locator(".msg .badge.warn")).toHaveText("error");
  await third.getByRole("button", { name: "Details" }).click();
  await expect(details.getByRole("alert")).toHaveText("internal_error: retrieval failed");
  await closeBoth();
  // Answered: no state on either message; the answer has its details.
  const fourth = await open(answered);
  await expect(fourth.locator(".msg")).toHaveCount(2);
  await expect(fourth.locator(".msg .badge.warn")).toHaveCount(0);
  await expect(fourth.getByRole("button", { name: "Details" })).toHaveCount(1);
});
