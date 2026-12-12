import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { adminKeyForm, allowConsoleError, expect, expectAccessible, menuViews, openPage, seed, signIn, signInAs, storeUnreadableSecret, test, title, withTestDatabase } from "./helpers.js";

test("refuses a wrong admin key and stays on the sign-in page", async ({ page }) => {
  await page.goto("/admin/");
  const form = await adminKeyForm(page);
  await form.locator("input").fill("ga_admin_wrong");
  // The refused key is a 401 from the API; the browser logs that failed request on its own.
  allowConsoleError(page, /status of 401 .*\/v1\/admin\/me$/);
  await form.locator('button[type="submit"]').click();
  // A new installation (no account has a password yet) shows a notice of its own above the form: find the refusal by its text.
  await expect(page.locator(".login .notice", { hasText: "This key is wrong or has been revoked" })).toBeVisible();
  await expect(form.locator("input")).toHaveAttribute("aria-invalid", "true");
  await expect(page.locator(".nav")).toHaveCount(0);
});

for (const lang of ["en", "it", "zh"]) {
  test(`opens every page in the menu (${lang})`, async ({ page }) => {
    await signIn(page, { lang });
    await expect(page.locator("html")).toHaveAttribute("lang", lang);
    const views = await menuViews(page);
    expect(views.length).toBeGreaterThan(10);
    for (const view of views) {
      await openPage(page, view);
      await expect(page.locator(`.nav [data-view="${view}"]`)).toHaveAttribute("aria-current", "page");
      await expect(title(page)).toHaveText(await page.locator(`.nav [data-view="${view}"]`).innerText());
    }
  });
}

for (const colorScheme of ["light", "dark"]) {
  test(`every page meets WCAG 2.1 AA (axe, ${colorScheme} theme)`, async ({ page }) => {
    await page.emulateMedia({ colorScheme });
    await page.goto("/admin/");
    await expectAccessible(page);
    await signIn(page);
    for (const view of await menuViews(page)) {
      await openPage(page, view);
      await expectAccessible(page);
    }
  });
}

test("asks before deleting, in the console's own dialog", async ({ page }) => {
  await signIn(page);
  await openPage(page, "webhooks");
  // A webhook to delete: created through the API so the test does not depend on the form.
  const created = await page.evaluate(async () => {
    const r = await fetch("/v1/admin/webhooks", {
      method: "POST",
      headers: { authorization: `Bearer ${sessionStorage.getItem("m-ai-a-admin-key")}`, "content-type": "application/json" },
      body: JSON.stringify({ url: "https://hooks.example.com/e2e", events: ["conversation.created"] }),
    });
    return r.ok;
  });
  expect(created).toBe(true);
  await openPage(page, "overview");
  await openPage(page, "webhooks");
  await expect(page.locator("main")).toContainText("hooks.example.com");
  await page.getByRole("button", { name: "Delete" }).first().click();
  const dialog = page.locator("dialog[open]");
  await expect(dialog).toHaveAccessibleDescription(/Delete this webhook\?/);
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.locator("main")).toContainText("hooks.example.com");
  await page.getByRole("button", { name: "Delete" }).first().click();
  await page.locator("dialog[open]").getByRole("button", { name: "Delete" }).click();
  await expect(page.locator("main")).not.toContainText("hooks.example.com");
});

test("tries an unsaved assistant change in the preview", async ({ page }) => {
  await signIn(page);
  await openPage(page, "assistants");
  await page.getByRole("button", { name: "Edit" }).first().click();
  const dialog = page.locator("dialog[open]");
  await expect(dialog.locator(".pv")).toBeVisible();
  await dialog.getByPlaceholder("Ask a question…").fill("How do I add the assistant to my website?");
  await dialog.getByRole("button", { name: "Ask", exact: true }).click();
  const answer = dialog.locator(".pv-log .bubble.ai").last();
  await expect(answer).not.toContainText("Thinking…");
  await expect(answer.locator(".body")).toContainText(/script/i);
  await dialog.getByRole("button", { name: "Start over" }).click();
  await expect(dialog.locator(".pv-log .bubble")).toHaveCount(0);
});

/** GET or PATCH through the admin API with the signed-in session's key, from the page. */
const adminApi = (page, method, path, body) =>
  page.evaluate(
    async ([m, p, b]) => {
      const r = await fetch(`/v1/admin${p}`, {
        method: m,
        headers: { authorization: `Bearer ${sessionStorage.getItem("m-ai-a-admin-key")}`, ...(b ? { "content-type": "application/json" } : {}) },
        body: b ? JSON.stringify(b) : undefined,
      });
      return r.status === 204 ? null : r.json();
    },
    [method, path, body],
  );

test("writes an assistant's texts in another language, under a language bar, and keeps them", async ({ page }) => {
  const it = { greeting: "Ciao! Chiedimi pure del prodotto.", message: "Ho inoltrato la tua richiesta a un operatore: ti risponderemo presto." };
  await signIn(page);
  await openPage(page, "assistants");
  const [first] = await adminApi(page, "GET", "/assistants");
  try {
    await page.getByRole("button", { name: "Edit" }).first().click();
    const dialog = page.locator("dialog[open]");
    const group = dialog.getByRole("group", { name: "Texts for visitors" });
    const tabs = group.getByRole("tab");
    const mainLanguage = group.getByRole("combobox", { name: /^Language of the main texts/ });
    // The seed's assistant names the installation's language for its main texts: its tab has that name.
    await expect(tabs).toHaveText(["English"]);
    await expect(tabs.first()).toHaveAttribute("aria-selected", "true");
    // Not set: one tab, "Main texts", and a version needs the main texts' language first: the console asks for it.
    await mainLanguage.selectOption("");
    await expect(tabs).toHaveText(["Main texts"]);
    const add = group.getByRole("button", { name: "+ Add a language" });
    await add.click();
    await expect(mainLanguage).toBeFocused();
    await expect(mainLanguage).toHaveAccessibleDescription(/First choose the language of the main texts/);
    await mainLanguage.selectOption("en");
    await expect(tabs).toHaveText(["English"]);
    // The menu offers the interface languages not used yet, each by its own name; English is the main one.
    await add.click();
    const menu = group.locator(".lang-add");
    await expect(menu.getByRole("button", { name: "Italiano" })).toBeVisible();
    await expect(menu.getByRole("button", { name: "English", exact: true })).toHaveCount(0);
    await menu.getByRole("button", { name: "Italiano" }).click();
    await expect(menu).toBeHidden();
    const italian = group.getByRole("tab", { name: /^Italiano/ });
    await expect(italian).toHaveAttribute("aria-selected", "true");
    const panel = group.getByRole("tabpanel", { name: /^Italiano/ });
    await expect(panel.locator('[name="texts.it.name"]')).toBeFocused();
    // Each field shows its main text; the suggestions say that none are shown instead.
    const greeting = panel.locator('[name="texts.it.greeting"]');
    await expect(panel.locator("label", { has: page.locator('[name="texts.it.greeting"]') })).toContainText(`Main text: ${first.greeting}`);
    await expect(panel.locator("label", { has: page.locator('[name="texts.it.suggestions"]') })).toContainText("Empty: no suggested questions in this language.");
    // Without its own handoff message, a visitor writing Italian reads the built-in one in Italian, not the main one.
    const messageHint = panel.locator("label", { has: page.locator('[name="handoff.messages.it"]') });
    await expect(messageHint).toContainText("Empty: visitors who write in this language read the built-in message, in this language.");
    // The team's own main message reaches them as written, after one line in Italian: the hint follows the main field.
    const mainMessage = dialog.locator('[name="handoff.message"]');
    const builtInMessage = await mainMessage.inputValue();
    await mainMessage.fill("Request sent. For urgent matters call 0123 456789 between 9 and 12.");
    await expect(messageHint).toContainText("Empty: visitors who write in this language read one line in their language, then the main message as written: “Request sent. For urgent matters call 0123 456789 between 9 and 12.”");
    await mainMessage.fill(`Request sent. ${"Our office hours are Monday to Friday. ".repeat(5)}`);
    await expect(messageHint).toContainText(`as written: “Request sent. ${"Our office hours are Monday to Friday. ".repeat(5).slice(0, 120 - "Request sent. ".length)}…”`);
    // On a phone (390 px with text at 130 %: 300 px) the sentence takes several lines: the main message still begins.
    const size = page.viewportSize();
    await page.setViewportSize({ width: 300, height: 700 });
    const quoteShows = () =>
      messageHint.locator(".clamp").evaluate((hint) => {
        const quote = hint.querySelector("span").firstChild;
        const range = document.createRange();
        range.setStart(quote, 0);
        range.setEnd(quote, "“Request sent.".length);
        return [...range.getClientRects()].every((r) => r.bottom <= hint.getBoundingClientRect().bottom + 0.5);
      });
    expect(await quoteShows()).toBe(true);
    await page.setViewportSize(size);
    await mainMessage.fill(builtInMessage);
    await expect(messageHint).toContainText("Empty: visitors who write in this language read the built-in message, in this language.");
    await expect(messageHint).not.toContainText("as written");
    // The tab counts the main texts it lacks: name, greeting, suggestions, disclaimer.
    const count = italian.locator(".badge");
    await expect(count).toHaveText("4");
    await greeting.fill(it.greeting);
    await expect(count).toHaveText("3");
    await expect(italian).toHaveAccessibleName(/^Italiano\W+3 main texts not yet in this language$/);
    // The handoff message is edited here too, and the notes above Save list what to check.
    await panel.locator('[name="handoff.messages.it"]').fill(it.message);
    await expect(dialog.locator(".notice.lines")).toContainText("Italiano: 3 texts are only in the main language.");
    // As the readiness check counts: a template's refusal message reaches each visitor in their language, one's own does not.
    const refusal = dialog.locator('[name="guardrails.refusalMessage"]');
    const ownRefusal = await refusal.inputValue();
    const [template] = (await adminApi(page, "GET", "/assistant-templates?locale=it")).filter((t) => t.assistant.refusalMessage);
    await refusal.fill(template.assistant.refusalMessage);
    await expect(count).toHaveText("3");
    await refusal.fill("We cannot help with this here: please call the office.");
    await expect(count).toHaveText("4");
    await refusal.fill(ownRefusal);
    await expect(count).toHaveText("3");
    // Texts only the server picks (here the handoff message) need no language for the main texts, and the chat does
    // not offer their language, so none is missing on screen (the tab still counts them); a greeting needs both.
    const notes = dialog.locator(".notice.lines");
    await greeting.fill("");
    await tabs.first().click();
    await mainLanguage.selectOption("");
    await expect(count).toHaveText("4");
    await expect(notes).toBeHidden();
    await italian.click();
    await greeting.fill(it.greeting);
    await expect(notes).toContainText("Choose the language of the main texts");
    await expect(notes).toContainText("Italiano: 3 texts are only in the main language.");
    await tabs.first().click();
    await mainLanguage.selectOption("en");
    await expect(notes).not.toContainText("Choose the language of the main texts");
    await italian.click();
    // Arrow keys move between the tabs.
    await italian.focus();
    await page.keyboard.press("ArrowLeft");
    await expect(group.getByRole("tab", { name: "English" })).toBeFocused();
    await expect(group.getByRole("tab", { name: "English" })).toHaveAttribute("aria-selected", "true");
    await expectAccessible(page, { include: "dialog[open]" });

    // A text the server refuses lands on its field, in its tab.
    await italian.click();
    await panel.locator('[name="texts.it.teamName"]').fill("\u200B");
    await group.getByRole("tab", { name: "English" }).click();
    allowConsoleError(page, /status of 400 .*\/v1\/admin\/assistants\/ast_\w+$/);
    await dialog.getByRole("button", { name: "Save" }).click();
    const teamName = panel.locator('[name="texts.it.teamName"]');
    await expect(italian).toHaveAttribute("aria-selected", "true");
    await expect(teamName).toBeFocused();
    await expect(teamName).toHaveAttribute("aria-invalid", "true");
    await expect(teamName).toHaveAccessibleDescription(/^Team name shown to visitors \(Italiano\): /);
    await teamName.fill("");
    // After the save, the readiness check of the assistant's widgets: the demo widget is not ready, so it shows once.
    let checked = page.waitForResponse((r) => r.url().includes("/v1/admin/readiness?assistantId="));
    await dialog.getByRole("button", { name: "Save" }).click();
    await checked;
    const readiness = page.getByRole("dialog", { name: /^Readiness of / });
    // It gives the notes above Save as advice, for what is saved.
    await expect(readiness.locator('[data-check="assistant_languages"]').first()).toContainText("Italiano: 3 texts are only in the main language.");
    await readiness.getByRole("button", { name: "Close" }).first().click();
    await expect(page.locator("dialog[open]")).toHaveCount(0);
    const saved = (await adminApi(page, "GET", "/assistants")).find((a) => a.id === first.id);
    expect(saved.mainLanguage).toBe("en");
    expect(saved.texts).toEqual({ it: { greeting: it.greeting } });
    expect(saved.handoff.messages).toEqual({ it: it.message });

    // The version history shows them by language (the main texts were English already: no line for their language).
    await page.getByRole("button", { name: "History" }).first().click();
    await page.getByRole("dialog", { name: /^History of / }).getByRole("button", { name: "Compare" }).first().click();
    const compare = page.getByRole("dialog", { name: /compared with live/ });
    await expect(compare.getByRole("row", { name: /Language of the main texts/ })).toHaveCount(0);
    await expect(compare.getByRole("row", { name: /Texts in other languages/ })).toContainText(`Greeting: ${it.greeting}`);
    await expect(compare.getByRole("row", { name: /Message in other languages/ })).toContainText(`Italiano: ${it.message}`);
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await expect(page.locator("dialog[open]")).toHaveCount(0);

    // Opened again: the version is there; removing it asks first, and Cancel keeps it.
    await page.getByRole("button", { name: "Edit" }).first().click();
    await expect(tabs).toHaveText(["English", /^Italiano/]);
    await italian.click();
    await expect(greeting).toHaveValue(it.greeting);
    await expect(panel.locator('[name="handoff.messages.it"]')).toHaveValue(it.message);
    await panel.getByRole("button", { name: "Remove this language" }).click();
    await expect(page.locator("dialog[open]").last()).toHaveAccessibleDescription(/Remove the texts in Italiano\?/);
    await page.locator("dialog[open]").last().getByRole("button", { name: "Cancel" }).click();
    await expect(italian).toBeVisible();
    await panel.getByRole("button", { name: "Remove this language" }).click();
    await page.locator("dialog[open]").last().getByRole("button", { name: "Remove" }).click();
    await expect(tabs).toHaveText(["English"]);
    await expect(tabs.first()).toBeFocused();
    await mainLanguage.selectOption("");
    // The same blocking items as after the first save: not shown again.
    checked = page.waitForResponse((r) => r.url().includes("/v1/admin/readiness?assistantId="));
    await dialog.getByRole("button", { name: "Save" }).click();
    await checked;
    await expect(page.locator("dialog[open]")).toHaveCount(0);
    const after = (await adminApi(page, "GET", "/assistants")).find((a) => a.id === first.id);
    expect([after.texts, after.handoff.messages, after.mainLanguage]).toEqual([{}, {}, null]);
    // Now the version history has a line for the language of the main texts.
    await page.getByRole("button", { name: "History" }).first().click();
    await page.getByRole("dialog", { name: /^History of / }).getByRole("button", { name: "Compare" }).first().click();
    await expect(compare.getByRole("row", { name: /Language of the main texts/ })).toContainText("English");
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await expect(page.locator("dialog[open]")).toHaveCount(0);
  } finally {
    // The other tests (and the widget's) expect the seed's assistant as it was.
    await adminApi(page, "PATCH", `/assistants/${first.id}`, { texts: {}, mainLanguage: first.mainLanguage, handoff: { ...first.handoff, messages: {} } });
  }
});

test("counts in the notes above Save only the texts in other languages that the chat shows, as the readiness check", async ({ page }) => {
  await signIn(page);
  const [first] = await adminApi(page, "GET", "/assistants");
  let widgetId = null;
  try {
    // The seed's assistant with English main texts, a widget of it in Italian, and a version in a language the chat
    // has no interface for that holds only a text the server picks by the language visitors write in.
    await adminApi(page, "POST", "/widgets", { assistantId: first.id, name: "Notes e2e", defaultLocale: "it" });
    widgetId = (await adminApi(page, "GET", "/widgets")).find((w) => w.name === "Notes e2e").id;
    await adminApi(page, "PATCH", `/assistants/${first.id}`, { mainLanguage: "en", texts: { pl: { teamName: "Zespół obsługi" } } });
    await openPage(page, "assistants");
    await page.getByRole("button", { name: "Edit" }).first().click();
    const dialog = page.locator("dialog[open]");
    const group = dialog.getByRole("group", { name: "Texts for visitors" });
    const notes = dialog.locator(".notice.lines");
    const widgetNote = "Widget “Notes e2e” is in Italiano and these texts have none in Italiano: it shows them in English.";
    // The Polish team name reaches visitors in any language: no note for it. The Italian widget has no Italian texts.
    await expect(notes).toContainText(widgetNote);
    await expect(notes).not.toContainText("the chat has no interface");
    // An Italian version with only the handoff message (picked by the server too) leaves the widget on the main texts.
    await group.getByRole("button", { name: "+ Add a language" }).click();
    await group.locator(".lang-add").getByRole("button", { name: "Italiano" }).click();
    await dialog.locator('[name="handoff.messages.it"]').fill("Ho inoltrato la tua richiesta a un operatore.");
    await expect(notes).toContainText(widgetNote);
    await dialog.locator('[name="texts.it.greeting"]').fill("Ciao! Come posso aiutarti?");
    await expect(notes).not.toContainText(widgetNote);
    // A Polish greeting is a text the chat shows, and it has no Polish interface: now the note.
    await group.getByRole("tab", { name: /^polski/i }).click();
    await dialog.locator('[name="texts.pl.greeting"]').fill("Dzień dobry!");
    await expect(notes).toContainText("the chat has no interface in this language");
  } finally {
    // The other tests expect the seed's assistant as it was, and no extra widget.
    if (widgetId) await adminApi(page, "DELETE", `/widgets/${widgetId}`);
    await adminApi(page, "PATCH", `/assistants/${first.id}`, { texts: {}, mainLanguage: first.mainLanguage });
  }
});

test("Blank assistant puts back the texts a template replaced and the language they are in", async ({ page }) => {
  await signIn(page);
  const defaults = await adminApi(page, "GET", "/defaults");
  await openPage(page, "assistants");
  await page.getByRole("button", { name: "New assistant" }).click();
  const dialog = page.locator("dialog[open]");
  const mainLanguage = dialog.getByRole("combobox", { name: /^Language of the main texts/ });
  const start = dialog.getByRole("combobox", { name: /^Start from/ });
  const greeting = dialog.locator('[name="greeting"]');
  await expect(mainLanguage).toHaveValue(defaults.language);
  const blank = await greeting.inputValue();
  // Main texts in another language the templates are written in: the template fills them in it.
  const other = defaults.language === "it" ? "en" : "it";
  await mainLanguage.selectOption(other);
  const [template] = await adminApi(page, "GET", `/assistant-templates?locale=${other}`);
  await start.selectOption(template.id);
  await expect(greeting).toHaveValue(template.assistant.greeting);
  await expect(mainLanguage).toHaveValue(other);
  // Blank: the texts the form started with, in the language they are written in.
  await start.selectOption("");
  await expect(greeting).toHaveValue(blank);
  await expect(mainLanguage).toHaveValue(defaults.language);
});

test("a save that leaves the texts in other languages as they were keeps those someone else saved meanwhile", async ({ page }) => {
  await signIn(page);
  const [first] = await adminApi(page, "GET", "/assistants");
  let widgetId = null;
  try {
    await adminApi(page, "PATCH", `/assistants/${first.id}`, { texts: { it: { greeting: "Ciao!" } }, handoff: { ...first.handoff, messages: { it: "Ti risponderemo presto." } } });
    await adminApi(page, "POST", "/widgets", { assistantId: first.id, name: "Stale e2e", texts: { it: { subtitle: "Aiuto", privacyUrl: "https://www.example.org/it/privcy" } } });
    widgetId = (await adminApi(page, "GET", "/widgets")).find((w) => w.name === "Stale e2e").id;

    // A widget form opened, then another administrator corrects the Italian privacy address; this form renames it.
    await openPage(page, "widgets");
    await page.locator("tr", { hasText: "Stale e2e" }).getByRole("button", { name: "Edit" }).click();
    const widgetForm = page.getByRole("dialog", { name: "Edit Stale e2e" });
    await expect(widgetForm.locator('[name="texts.it.privacyUrl"]')).toHaveValue("https://www.example.org/it/privcy");
    const corrected = { it: { subtitle: "Aiuto", privacyUrl: "https://www.example.org/it/privacy" } };
    await adminApi(page, "PATCH", `/widgets/${widgetId}`, { texts: corrected });
    await widgetForm.getByLabel("Name", { exact: true }).fill("Stale e2e renamed");
    await widgetForm.getByRole("button", { name: "Save" }).click();
    // Saved meanwhile: the console asks first.
    await page.locator("dialog[open]").last().getByRole("button", { name: "Save anyway" }).click();
    await expect(widgetForm).toBeHidden();
    await expect.poll(async () => (await adminApi(page, "GET", `/widgets/${widgetId}`)).name).toBe("Stale e2e renamed");
    expect((await adminApi(page, "GET", `/widgets/${widgetId}`)).texts).toEqual(corrected);

    // The same for an assistant: its texts and handoff messages in other languages.
    await page.goto("/admin/");
    await openPage(page, "assistants");
    await page.getByRole("button", { name: "Edit" }).first().click();
    const assistantForm = page.locator("dialog[open]");
    await expect(assistantForm.locator('[name="texts.it.greeting"]')).toHaveValue("Ciao!");
    await adminApi(page, "PATCH", `/assistants/${first.id}`, { texts: { it: { greeting: "Buongiorno!" } }, handoff: { ...first.handoff, messages: { it: "Un operatore ti risponderà presto." } } });
    await assistantForm.locator('[name="name"]').fill(`${first.name} renamed`);
    await assistantForm.getByRole("button", { name: "Save" }).click();
    // Saved meanwhile: the console asks first.
    await page.locator("dialog[open]").last().getByRole("button", { name: "Save anyway" }).click();
    await expect.poll(async () => (await adminApi(page, "GET", `/assistants/${first.id}`)).name).toBe(`${first.name} renamed`);
    const saved = await adminApi(page, "GET", `/assistants/${first.id}`);
    expect([saved.texts, saved.handoff.messages]).toEqual([{ it: { greeting: "Buongiorno!" } }, { it: "Un operatore ti risponderà presto." }]);
  } finally {
    // The other tests expect the seed's assistant as it was, and no extra widget.
    if (widgetId) await adminApi(page, "DELETE", `/widgets/${widgetId}`);
    await adminApi(page, "PATCH", `/assistants/${first.id}`, { name: first.name, texts: {}, handoff: { ...first.handoff, messages: {} } });
  }
});

test("a widget form saved after someone else saved the widget asks first, as the assistant form does", async ({ page, browser }) => {
  await signIn(page);
  const [first] = await adminApi(page, "GET", "/assistants");
  const name = "Meanwhile e2e";
  const misspelled = "https://www.example.org/it/privcy";
  const corrected = "https://www.example.org/it/privacy";
  let widgetId = null;
  const other = await browser.newPage();
  try {
    await adminApi(page, "POST", "/widgets", { assistantId: first.id, name, texts: { it: { subtitle: "Aiuto", privacyUrl: misspelled } } });
    widgetId = (await adminApi(page, "GET", "/widgets")).find((w) => w.name === name).id;
    const saved = async () => (await adminApi(page, "GET", `/widgets/${widgetId}`)).texts.it;
    /** The widget's form, on its Italian texts, from the list of the Widgets page as it loads. */
    const open = async (p) => {
      await p.goto("/admin/");
      await openPage(p, "widgets");
      await p.locator("tr", { hasText: name }).getByRole("button", { name: "Edit" }).click();
      const form = p.getByRole("dialog", { name: `Edit ${name}` });
      await form.getByRole("group", { name: "Texts for visitors" }).getByRole("tab", { name: /^Italiano/ }).click();
      return form;
    };
    await signIn(other);
    // One administrator opens the form; another, in their own, corrects the Italian privacy address and saves.
    let mine = await open(page);
    let theirs = await open(other);
    await theirs.locator('[name="texts.it.privacyUrl"]').fill(corrected);
    await theirs.getByRole("button", { name: "Save" }).click();
    await expect(theirs).toBeHidden();
    // The first changes the Italian subtitle in the form opened before: asked first; on Cancel nothing is saved.
    await mine.locator('[name="texts.it.subtitle"]').fill("Assistenza");
    await mine.getByRole("button", { name: "Save" }).click();
    const ask = page.locator("dialog[open]").last();
    await expect(ask).toContainText("Someone else saved this widget meanwhile: reload to see their changes.");
    await ask.getByRole("button", { name: "Cancel" }).click();
    await expect(mine.getByText("Not saved. To see the other changes, close this window and open the widget again.")).toBeVisible();
    expect(await saved()).toEqual({ subtitle: "Aiuto", privacyUrl: corrected });
    // As the message says: closed and opened again from the same page, the form shows the correction, and keeps it.
    await mine.getByRole("button", { name: "Close" }).click();
    await page.locator("dialog[open]").last().getByRole("button", { name: "Leave without saving" }).click();
    await expect(mine).toBeHidden();
    await page.locator("tr", { hasText: name }).getByRole("button", { name: "Edit" }).click();
    mine = page.getByRole("dialog", { name: `Edit ${name}` });
    await mine.getByRole("group", { name: "Texts for visitors" }).getByRole("tab", { name: /^Italiano/ }).click();
    await expect(mine.locator('[name="texts.it.privacyUrl"]')).toHaveValue(corrected);
    await mine.locator('[name="texts.it.subtitle"]').fill("Assistenza");
    await mine.getByRole("button", { name: "Save" }).click();
    await expect(mine).toBeHidden();
    await expect.poll(saved).toEqual({ subtitle: "Assistenza", privacyUrl: corrected });
    // Saved anyway: the form's version replaces the other's, as the question says.
    mine = await open(page);
    theirs = await open(other);
    await theirs.locator('[name="texts.it.subtitle"]').fill("Supporto");
    await theirs.getByRole("button", { name: "Save" }).click();
    await expect(theirs).toBeHidden();
    await mine.locator('[name="texts.it.privacyUrl"]').fill("https://www.example.org/it/privacy-policy");
    await mine.getByRole("button", { name: "Save" }).click();
    await page.locator("dialog[open]").last().getByRole("button", { name: "Save anyway" }).click();
    await expect(mine).toBeHidden();
    await expect.poll(saved).toEqual({ subtitle: "Assistenza", privacyUrl: "https://www.example.org/it/privacy-policy" });
  } finally {
    await other.close();
    if (widgetId) await adminApi(page, "DELETE", `/widgets/${widgetId}`);
  }
});

test("the assistant form opens with what someone else saved after the page loaded", async ({ page }) => {
  await signIn(page);
  await openPage(page, "assistants");
  const [first] = await adminApi(page, "GET", "/assistants");
  try {
    // Saved by another administrator once this page has its list.
    await adminApi(page, "PATCH", `/assistants/${first.id}`, { texts: { it: { greeting: "Buongiorno!" } } });
    const edit = page.getByRole("button", { name: "Edit" }).first();
    await edit.click();
    const form = page.locator("dialog[open]");
    await expect(form.locator('[name="texts.it.greeting"]')).toHaveValue("Buongiorno!");
    // Read while the button keeps the focus: closed, the form gives it back.
    await form.getByRole("button", { name: "Close" }).click();
    await expect(form).toHaveCount(0);
    await expect(edit).toBeFocused();
    // Saved again by the other while the form is open: asked first; on Cancel nothing is saved, and the form says how
    // to see the other changes.
    await edit.click();
    const again = page.locator("dialog[open]").first();
    await expect(again.locator('[name="texts.it.greeting"]')).toHaveValue("Buongiorno!");
    await adminApi(page, "PATCH", `/assistants/${first.id}`, { texts: { it: { greeting: "Salve!" } } });
    await again.locator('[name="name"]').fill(`${first.name} renamed`);
    await again.getByRole("button", { name: "Save" }).click();
    await page.locator("dialog[open]").last().getByRole("button", { name: "Cancel" }).click();
    await expect(again.getByText("Not saved. To see the other changes, close this window and open the assistant again.")).toBeVisible();
    expect((await adminApi(page, "GET", `/assistants/${first.id}`)).name).toBe(first.name);
    await again.getByRole("button", { name: "Close" }).click();
    await page.locator("dialog[open]").last().getByRole("button", { name: "Leave without saving" }).click();
    await expect(page.locator("dialog[open]")).toHaveCount(0);
  } finally {
    // The other tests expect the seed's assistant as it was.
    await adminApi(page, "PATCH", `/assistants/${first.id}`, { name: first.name, texts: {} });
  }
});

test("Edit reads the item first: one form for a double click, the error when the read fails, none on a page left meanwhile", async ({ page }) => {
  await signIn(page);
  const [first] = await adminApi(page, "GET", "/assistants");
  const name = "Read e2e";
  await adminApi(page, "POST", "/widgets", { assistantId: first.id, name });
  const widgetId = (await adminApi(page, "GET", "/widgets")).find((w) => w.name === name).id;
  /** Holds the reads of an item until go() answers them all (with an error when `fail`). */
  const held = [];
  const hold = (path, fail = false) =>
    page.route(`**/v1/admin${path}`, async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      await new Promise((r) => held.push(r));
      if (!fail) return route.fallback();
      return route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: { code: "internal", message: "the widget could not be read" } }) });
    });
  const go = () => held.splice(0).forEach((r) => r());
  const widgetEdit = () => page.locator("tr", { hasText: name }).getByRole("button", { name: "Edit" });
  const form = page.getByRole("dialog", { name: `Edit ${name}` });
  try {
    await openPage(page, "widgets");
    // A double click while the widget is read: one read, one form; the button shows it is at work, still enabled.
    await hold(`/widgets/${widgetId}`);
    await widgetEdit().dblclick();
    await expect(widgetEdit()).toHaveAttribute("aria-busy", "true");
    await expect(widgetEdit()).toBeEnabled();
    await expect(widgetEdit()).toHaveCSS("cursor", "progress");
    // Time for a second read, if the second click asked for one.
    await page.waitForTimeout(500);
    expect(held.length).toBe(1);
    go();
    await expect(form).toBeVisible();
    await expect(page.locator("dialog[open]")).toHaveCount(1);
    await form.getByRole("button", { name: "Close" }).click();
    await expect(form).toBeHidden();
    await expect(widgetEdit()).not.toHaveAttribute("aria-busy", "true");
    await page.unroute(`**/v1/admin/widgets/${widgetId}`);

    // A read that fails: its error, and no form.
    allowConsoleError(page, /status of 500 .*\/v1\/admin\/widgets\/wgt_\w+$/);
    await hold(`/widgets/${widgetId}`, true);
    await widgetEdit().click();
    await expect.poll(() => held.length).toBe(1);
    go();
    const error = page.getByRole("dialog", { name: "Something went wrong" });
    await expect(error).toBeVisible();
    await expect(form).toHaveCount(0);
    await error.getByRole("button", { name: "Close" }).first().click();
    await page.unroute(`**/v1/admin/widgets/${widgetId}`);

    // Left meanwhile: the read comes back on another page, where no form opens.
    for (const [view, path, edit, elsewhere] of [
      ["widgets", `/widgets/${widgetId}`, widgetEdit, "assistants"],
      ["assistants", `/assistants/${first.id}`, () => page.locator("tr", { hasText: first.name }).first().getByRole("button", { name: "Edit" }), "widgets"],
    ]) {
      await openPage(page, view);
      await hold(path);
      await edit().click();
      await expect.poll(() => held.length).toBe(1);
      await openPage(page, elsewhere);
      const read = page.waitForResponse((r) => r.url().endsWith(`/v1/admin${path}`) && r.request().method() === "GET");
      go();
      await read;
      // Time for a form to open, if it would.
      await page.waitForTimeout(500);
      await expect(page.locator("dialog[open]"), view).toHaveCount(0);
      await page.unroute(`**/v1/admin${path}`);
    }
  } finally {
    go();
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await adminApi(page, "DELETE", `/widgets/${widgetId}`);
  }
});

test("the widget form asks once: refused by the server after Save anyway, the corrected save goes without asking again", async ({ page }) => {
  await signIn(page);
  const [first] = await adminApi(page, "GET", "/assistants");
  const name = "Once e2e";
  await adminApi(page, "POST", "/widgets", { assistantId: first.id, name, texts: { it: { subtitle: "Aiuto" } } });
  const widgetId = (await adminApi(page, "GET", "/widgets")).find((w) => w.name === name).id;
  try {
    await openPage(page, "widgets");
    await page.locator("tr", { hasText: name }).getByRole("button", { name: "Edit" }).click();
    const form = page.getByRole("dialog", { name: `Edit ${name}` });
    await form.getByRole("group", { name: "Texts for visitors" }).getByRole("tab", { name: /^Italiano/ }).click();
    // Saved by someone else meanwhile; this form saves anyway an address the server refuses.
    await adminApi(page, "PATCH", `/widgets/${widgetId}`, { texts: { it: { subtitle: "Supporto" } } });
    allowConsoleError(page, /status of 400 .*\/v1\/admin\/widgets\/wgt_\w+$/);
    await form.locator('[name="texts.it.privacyUrl"]').fill("javascript:alert(1)");
    await form.getByRole("button", { name: "Save" }).click();
    await page.locator("dialog[open]").last().getByRole("button", { name: "Save anyway" }).click();
    await expect(form.getByRole("alert")).toBeVisible();
    // Corrected: saved without asking again, as the form already took the other save in.
    await form.locator('[name="texts.it.privacyUrl"]').fill("https://www.example.org/it/privacy");
    await form.getByRole("button", { name: "Save" }).click();
    await expect(form).toBeHidden();
    expect((await adminApi(page, "GET", `/widgets/${widgetId}`)).texts.it).toEqual({ subtitle: "Aiuto", privacyUrl: "https://www.example.org/it/privacy" });
  } finally {
    await adminApi(page, "DELETE", `/widgets/${widgetId}`);
  }
});

test("the assistant form keeps a source someone else attached after the page loaded, listed or not", async ({ page }) => {
  await signIn(page);
  await openPage(page, "assistants");
  const [first] = await adminApi(page, "GET", "/assistants");
  const source = "Attached meanwhile e2e";
  let sourceId = null;
  try {
    // Made and attached by another administrator once this page has its lists.
    sourceId = (await adminApi(page, "POST", "/sources", { name: source, type: "manual" })).id;
    await adminApi(page, "PATCH", `/assistants/${first.id}`, { sourceIds: [...first.sourceIds, sourceId] });
    const form = page.getByRole("dialog", { name: `Edit ${first.name}` });
    /** Opens the form from the Assistants page, changes only the greeting and saves. */
    const saveGreeting = async (greeting, listed) => {
      await page.locator("tr", { hasText: first.name }).first().getByRole("button", { name: "Edit" }).click();
      const box = form.getByRole("checkbox", { name: new RegExp(source) });
      if (listed) await expect(box).toBeChecked();
      else await expect(box).toHaveCount(0);
      await form.locator('[name="greeting"]').fill(greeting);
      await form.getByRole("button", { name: "Save" }).click();
      await expect(form).toBeHidden();
      const saved = await adminApi(page, "GET", `/assistants/${first.id}`);
      expect([saved.greeting, saved.sourceIds.includes(sourceId)]).toEqual([greeting, true]);
    };
    // Listed now: its box, ticked.
    await saveGreeting("Hello from this form", true);
    // Not in the form's list (attached just after it was read): kept all the same.
    await page.goto("/admin/");
    await openPage(page, "assistants");
    await page.route("**/v1/admin/sources", async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, json: (await response.json()).filter((x) => x.id !== sourceId) });
    });
    await saveGreeting("Hello again", false);
  } finally {
    await page.unrouteAll({ behavior: "ignoreErrors" });
    // The other tests expect the seed's assistant as it was.
    await adminApi(page, "PATCH", `/assistants/${first.id}`, { greeting: first.greeting, sourceIds: first.sourceIds });
    if (sourceId) await adminApi(page, "DELETE", `/sources/${sourceId}`);
  }
});

test("the widget form keeps an assistant someone else made and chose after the page loaded, listed or not", async ({ page }) => {
  await signIn(page);
  const [first] = await adminApi(page, "GET", "/assistants");
  const name = "Chosen meanwhile e2e";
  const theirs = "Their assistant e2e";
  await adminApi(page, "POST", "/widgets", { assistantId: first.id, name });
  const widgetId = (await adminApi(page, "GET", "/widgets")).find((w) => w.name === name).id;
  let assistantId = null;
  try {
    await openPage(page, "widgets");
    // Made and chosen by another administrator once this page has its lists.
    assistantId = (await adminApi(page, "POST", "/assistants", { name: theirs })).id;
    await adminApi(page, "PATCH", `/widgets/${widgetId}`, { assistantId });
    const form = page.getByRole("dialog", { name: `Edit ${name}` });
    /** Opens the form from the Widgets page, checks the assistant it shows, changes only the subtitle and saves. */
    const saveSubtitle = async (subtitle, shown) => {
      await page.locator("tr", { hasText: name }).getByRole("button", { name: "Edit" }).click();
      await expect(form.locator('[name="assistantId"] option:checked')).toHaveText(shown);
      await form.locator('[name="theme.subtitle"]').fill(subtitle);
      await form.getByRole("button", { name: "Save" }).click();
      await expect(form).toBeHidden();
      const saved = await adminApi(page, "GET", `/widgets/${widgetId}`);
      expect([saved.theme.subtitle, saved.assistantId]).toEqual([subtitle, assistantId]);
    };
    // Listed now: by its name.
    await saveSubtitle("Help desk", theirs);
    // Not in the form's list (chosen just after it was read): by its id, and kept.
    await page.goto("/admin/");
    await openPage(page, "widgets");
    await page.route("**/v1/admin/assistants", async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, json: (await response.json()).filter((x) => x.id !== assistantId) });
    });
    await saveSubtitle("Help desk 2", assistantId);
  } finally {
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await adminApi(page, "DELETE", `/widgets/${widgetId}`);
    if (assistantId) await adminApi(page, "DELETE", `/assistants/${assistantId}`);
  }
});

test("starts a new widget in the installation's language and keeps its texts in another language", async ({ page }) => {
  await signIn(page);
  const defaults = await adminApi(page, "GET", "/defaults");
  const other = defaults.languages.find((l) => l.code !== defaults.language);
  const main = defaults.languages.find((l) => l.code === defaults.language);
  let id = null;
  try {
    await openPage(page, "widgets");
    await page.getByRole("button", { name: "New widget" }).click();
    const dialog = page.locator("dialog[open]");
    // A new widget speaks the installation's language; its main texts' tab is named after it.
    const locale = dialog.locator('select[name="defaultLocale"]');
    await expect(locale).toHaveValue(defaults.language);
    const group = dialog.getByRole("group", { name: "Texts for visitors" });
    const tabs = group.getByRole("tab");
    await expect(tabs).toHaveText([main.name]);
    await dialog.getByLabel("Name", { exact: true }).fill("Languages e2e");
    await group.getByRole("button", { name: "+ Add a language" }).click();
    await group.locator(".lang-add").getByRole("button", { name: other.name }).click();
    const panel = group.getByRole("tabpanel", { name: new RegExp(`^${other.name}`) });
    const otherTab = group.getByRole("tab", { name: new RegExp(`^${other.name}`) });
    // On "auto", as the readiness check: a language with nothing in it yet asks for nothing, one with a text asks for the widget's language.
    const notes = dialog.locator(".notice.lines");
    await tabs.first().click();
    await locale.selectOption("");
    await expect(notes).not.toContainText("Choose the Default UI language");
    await otherTab.click();
    await panel.locator(`[name="texts.${other.code}.subtitle"]`).fill("Subtitle in another language");
    await expect(notes).toContainText("Choose the Default UI language");
    await tabs.first().click();
    await locale.selectOption(defaults.language);
    await expect(notes).not.toContainText("Choose the Default UI language");
    await otherTab.click();
    // An address the server refuses: marked on its field, in its tab.
    const noticeUrl = panel.locator(`[name="texts.${other.code}.noticeUrl"]`);
    await noticeUrl.fill("ftp://files.example.com/notice");
    await tabs.first().click();
    allowConsoleError(page, /status of 400 .*\/v1\/admin\/widgets$/);
    await dialog.getByRole("button", { name: "Create" }).click();
    await expect(noticeUrl).toBeFocused();
    await expect(noticeUrl).toHaveAttribute("aria-invalid", "true");
    await expect(noticeUrl).toHaveAccessibleDescription(new RegExp(`^Notice link \\(optional\\) \\(${other.name}\\): `));
    await noticeUrl.fill("");
    await dialog.getByRole("button", { name: "Create" }).click();
    const created = page.getByRole("dialog", { name: "Widget created" });
    await expect(created).toBeVisible();
    const widget = (await adminApi(page, "GET", "/widgets")).find((w) => w.name === "Languages e2e");
    id = widget.id;
    expect(widget.defaultLocale).toBe(defaults.language);
    expect(widget.texts).toEqual({ [other.code]: { subtitle: "Subtitle in another language" } });
    await created.getByRole("button", { name: "Close" }).first().click();

    // Opened again: the tab is there; removed with confirmation and saved, the version is gone.
    await page.locator("tr", { hasText: "Languages e2e" }).getByRole("button", { name: "Edit" }).click();
    const edit = page.locator("dialog[open]");
    await expect(edit.getByRole("group", { name: "Texts for visitors" }).getByRole("tab")).toHaveText([main.name, new RegExp(`^${other.name}`)]);
    await edit.getByRole("tab", { name: new RegExp(`^${other.name}`) }).click();
    await expect(edit.locator(`[name="texts.${other.code}.subtitle"]`)).toHaveValue("Subtitle in another language");
    await expectAccessible(page, { include: "dialog[open]" });
    await edit.getByRole("button", { name: "Remove this language" }).click();
    await page.locator("dialog[open]").last().getByRole("button", { name: "Remove" }).click();
    await expect(edit.getByRole("group", { name: "Texts for visitors" }).getByRole("tab")).toHaveText([main.name]);
    // After the save, its readiness check: it links no privacy notice yet, so it shows.
    const checked = page.waitForResponse((r) => r.url().includes(`/v1/admin/widgets/${id}/readiness`));
    await edit.getByRole("button", { name: "Save" }).click();
    await checked;
    await page.getByRole("dialog", { name: "Readiness of Languages e2e" }).getByRole("button", { name: "Close" }).first().click();
    await expect(page.locator("dialog[open]")).toHaveCount(0);
    expect((await adminApi(page, "GET", "/widgets")).find((w) => w.id === id).texts).toEqual({});
  } finally {
    if (id) await adminApi(page, "DELETE", `/widgets/${id}`);
  }
});

test("names the floor for answers without an AI model on its own in the version history", async ({ page }) => {
  await signIn(page);
  await openPage(page, "assistants");
  await page.getByRole("button", { name: "Edit" }).first().click();
  const floor = page.locator("dialog[open]").getByRole("combobox", { name: "Answers without an AI model" });
  // The form opens once Edit has read the assistant and its lists.
  await expect(floor).toBeVisible();
  // No floor above 0.5: higher ones refuse nearly every question the sources answer.
  expect(await floor.locator("option").evaluateAll((os) => os.map((o) => [o.value, o.textContent]))).toEqual([
    ["", "Server setting (normally Lenient)"],
    ["0", "Off: quote the closest passages, even unrelated ones"],
    ["0.25", "Lenient"],
    ["0.5", "Strict"],
  ]);
  await floor.selectOption({ label: "Strict" });
  await page.locator("dialog[open]").getByRole("button", { name: "Save" }).click();
  // After the save, the readiness check of the assistant's widget: the demo widget has blocking items open.
  await page.getByRole("dialog", { name: /^Readiness of / }).getByRole("button", { name: "Close" }).first().click();
  await expect(page.locator("dialog[open]")).toHaveCount(0);
  try {
    await page.getByRole("button", { name: "History" }).first().click();
    const history = page.getByRole("dialog", { name: /^History of / });
    // Not "Tone, length and time zone": the floor is not part of the answer style it is stored with.
    await expect(history.locator("tbody tr").first().locator("td").nth(2).locator(".badge")).toHaveText(["Answers without an AI model"]);
    await history.getByRole("button", { name: "Compare" }).first().click();
    const compare = page.getByRole("dialog", { name: /compared with live/ });
    await expect(compare.getByRole("row", { name: /Answers without an AI model/ })).toContainText("Strict");
    await expect(compare.getByRole("row", { name: /Tone, length and time zone/ })).toHaveCount(0);
  } finally {
    // Back to the server's floor, which the widget tests rely on.
    await page.evaluate(async () => {
      const headers = { authorization: `Bearer ${sessionStorage.getItem("m-ai-a-admin-key")}`, "content-type": "application/json" };
      const [a] = await (await fetch("/v1/admin/assistants", { headers })).json();
      await fetch(`/v1/admin/assistants/${a.id}`, { method: "PATCH", headers, body: JSON.stringify({ style: { ...a.style, quotesMinRelevance: null } }) });
    });
  }
});

test("connects an AI model and explains why a private address is refused", async ({ page }) => {
  await signIn(page);
  await openPage(page, "models");
  await page.getByRole("button", { name: "Connect a model" }).click();
  const dialog = page.locator("dialog[open]");
  await dialog.getByLabel("Kind of server").selectOption("ollama");
  await expect(dialog.getByLabel("Server address (base URL)")).toHaveValue("http://localhost:11434/v1");
  await dialog.getByRole("combobox", { name: /^Model/ }).fill("llama3.3");
  await expectAccessible(page, { include: "dialog[open]" });
  // The test server keeps the default: no calls to private addresses typed in the console.
  await dialog.getByRole("button", { name: "Test the connection" }).click();
  await expect(dialog.locator(".notice.error")).toContainText("OUTBOUND_ALLOW_PRIVATE_NETWORKS");
  await dialog.getByRole("textbox", { name: "Another alias" }).fill("support");
  await dialog.getByRole("button", { name: "Connect", exact: true }).click();
  await expect(page.locator("dialog[open]")).toHaveCount(0);
  const main = page.locator("main");
  await expect(main).toContainText("llama3.3");
  await expect(main.locator("table").first()).toContainText("support");
  await expect(main.locator(".chain").first()).toContainText("connected here");
  await page.getByRole("button", { name: "Disconnect" }).click();
  await page.locator("dialog[open]").getByRole("button", { name: "Disconnect" }).click();
  await expect(main).toContainText("No models connected here yet");
});

test("saves the vendor details, sets a model's region by hand and exports usage as a spreadsheet", async ({ page }) => {
  await signIn(page);
  await openPage(page, "settings");
  const card = page.getByRole("region", { name: "Vendor details" });
  await card.getByLabel("Legal name").fill("Example S.r.l.");
  await card.getByLabel("Hosting country").selectOption("IT");
  await expect(card).toContainText("In the European Union: models on your own network count as processing data in the EU.");
  await card.getByRole("button", { name: "Save" }).click();
  await expect(card.getByText("Saved.", { exact: true })).toBeVisible();
  await expect(card).toContainText("Last saved by");

  // The automatic region follows the address as it is typed; a choice by hand is saved and shown in the list.
  await openPage(page, "models");
  await page.getByRole("button", { name: "Connect a model" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Kind of server").selectOption("other");
  await dialog.getByLabel("Server address (base URL)").fill("https://bedrock-runtime.eu-central-1.amazonaws.com/openai/v1");
  await dialog.getByRole("combobox", { name: /^Model/ }).fill("gpt-eu");
  const region = dialog.getByLabel("Where it processes the data");
  await expect(region.getByRole("option").first()).toHaveText("Automatic: In the EU");
  await region.selectOption("unknown");
  await dialog.getByRole("button", { name: "Connect", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  const row = page.getByRole("table").first().getByRole("row").filter({ hasText: "gpt-eu" });
  await expect(row).toContainText("region not known");
  // In the order of its alias too, as a badge next to where it sends the data.
  await expect(page.getByRole("listitem").filter({ hasText: "gpt-eu" })).toHaveText(/gpt-eu\s*connected here\s*external service\s*region not known/);
  // Another address: the setting was for the old one, so the region is automatic again, and the list says so once.
  await row.getByRole("button", { name: "Edit" }).click();
  await page.getByRole("dialog").getByLabel("Server address (base URL)").fill("https://api.openai.com/v1");
  await page.getByRole("dialog").getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(row).toContainText("outside the EU");
  await expect(row).toContainText("Region back to Automatic: the address or model changed.");
  await openPage(page, "settings");
  await openPage(page, "models");
  await expect(row).toContainText("outside the EU");
  await expect(row).not.toContainText("Region back to Automatic");
  await row.getByRole("button", { name: "Disconnect" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Disconnect" }).click();

  // The overview's period as a CSV: a byte order mark, the header and one row per day.
  await openPage(page, "overview");
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Export" }).first().click()]);
  expect(download.suggestedFilename()).toMatch(/^usage-\d{4}-\d{2}-\d{2}-\d{4}-\d{2}-\d{2}-day-organisation\.csv$/);
  const bytes = readFileSync(await download.path());
  expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
  expect(bytes.subarray(3).toString("utf8").split("\r\n")[0]).toBe(
    "bucket,bucket_start,bucket_end,organisation_id,organisation_name,conversations,handoffs,resolved_by_assistant,runs,failed_runs,input_tokens,output_tokens,estimated_cost,cost_partial",
  );
  // Hours over 90 days are refused, in words.
  await page.getByRole("button", { name: "90 days" }).click();
  // The page of the new period, not the one it replaces.
  await expect(page.getByRole("region", { name: "Health and forecast" })).toContainText("Last 90 days");
  await page.getByText("Usage and performance").click();
  await page.getByLabel("One row per").selectOption("hour");
  // The second Export, next to its choices; the browser logs the refused request on its own.
  allowConsoleError(page, /status of 400 .*\/v1\/admin\/usage\/export/);
  await page.getByRole("button", { name: "Export" }).last().click();
  await expect(page.getByRole("dialog")).toContainText("at most 31 days");
});

test("sets up an assistant and its widget in one step", async ({ page, context }) => {
  await signIn(page);
  await openPage(page, "assistants");
  await page.getByRole("button", { name: "Quick setup" }).click();
  const dialog = page.locator("dialog[open]");
  const choices = dialog.getByRole("radio");
  await expect(choices.first()).toBeFocused();
  expect(await choices.count()).toBeGreaterThan(3);
  await expectAccessible(page, { include: "dialog[open]" });
  await choices.nth(1).check();
  await dialog.getByLabel(/^Address/).fill("not a web address");
  await dialog.getByRole("button", { name: "Create" }).click();
  await expect(dialog.locator(".notice.error")).toContainText("does not look like a web address");
  // No website: nothing is crawled, and the widget is allowed on this server for the sample page.
  await dialog.getByLabel(/^Address/).fill("");
  await dialog.getByLabel(/^Name/).fill("Quick setup e2e");
  await dialog.getByRole("button", { name: "Create" }).click();
  await expect(dialog).toContainText("Your assistant is ready.");
  await expect(dialog.locator("pre")).toContainText("<script");
  const [demo] = await Promise.all([context.waitForEvent("page"), dialog.getByRole("link", { name: "Try it on a sample page" }).click()]);
  await expect(demo.getByRole("button", { name: "Virtual assistant" })).toBeVisible();
  await demo.close();
  await dialog.getByRole("button", { name: "Close" }).first().click();
  await expect(page.locator("main")).toContainText("Quick setup e2e");
});

test("offers an AI draft in the inbox, and says when no model can write one", async ({ page }) => {
  await signIn(page);
  // A visitor asks for a person on the demo widget (allowed on this server's own origin).
  const ok = await page.evaluate(async (widgetId) => {
    const post = (path, body, token) =>
      fetch(path, { method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) }).then((r) => r.json());
    const { token } = await post("/v1/sessions", { widgetId, anonymousId: "e2e-inbox-draft-visitor-0001" });
    const conv = await post("/v1/conversations", {}, token);
    await post(`/v1/conversations/${conv.id}/runs`, { content: "Can a person help me with my invoice?" }, token);
    const r = await fetch(`/v1/conversations/${conv.id}/handoff`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ reason: "invoice question" }) });
    return r.ok;
  }, seed().widgetId);
  expect(ok).toBe(true);
  await openPage(page, "inbox");
  await page.locator(".inbox-item").first().click();
  await page.getByRole("button", { name: "Draft with AI" }).click();
  // The test server has no language model: the console says what is needed instead of failing silently.
  allowConsoleError(page, /status of 409 .*\/draft$/);
  await expect(page.locator(".inbox-pane .notice.error")).toContainText("needs a language model");
  await expect(page.getByRole("textbox", { name: "Reply" })).toHaveValue("");
});

test("shows a request for a person handed over at once as such in the inbox and the transcript, with no answer to correct", async ({ page }) => {
  await signIn(page);
  // With the confirmation off (1.0.47; with it on, the default, the same message gets the card: handoff.spec.js).
  const { assistantId } = await adminApi(page, "GET", `/widgets/${seed().widgetId}`);
  const { handoff } = await adminApi(page, "GET", `/assistants/${assistantId}`);
  await adminApi(page, "PATCH", `/assistants/${assistantId}`, { handoff: { ...handoff, confirm: false } });
  try {
    // A question, then a message that only asks for a person: handed over without a model, its answer has no text.
    const question = "Quali sono gli orari dello sportello anagrafe?";
    const ended = await page.evaluate(
      async ({ widgetId, question }) => {
        const post = (path, body, token) =>
          fetch(path, { method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) }).then((r) => r.json());
        const { token } = await post("/v1/sessions", { widgetId, anonymousId: "e2e-inbox-at-once-visitor-0001" });
        const conv = await post("/v1/conversations", {}, token);
        const ask = async (content) => {
          const { run } = await post(`/v1/conversations/${conv.id}/runs`, { content }, token);
          for (let i = 0; i < 100; i++) {
            const r = await fetch(`/v1/runs/${run.id}`, { headers: { authorization: `Bearer ${token}` } }).then((x) => x.json());
            if (r.status !== "queued" && r.status !== "running") return r.status;
            await new Promise((ok) => setTimeout(ok, 50));
          }
          return "running";
        };
        return [await ask(question), await ask("Vorrei parlare con una persona dell'ufficio")];
      },
      { widgetId: seed().widgetId, question },
    );
    expect(ended).toEqual(["completed", "completed"]);
    await openPage(page, "inbox");
    await page.locator(".inbox-item", { hasText: "Vorrei parlare con una persona dell'ufficio" }).click();
    const answers = page.locator(".inbox-thread .bubble.ai");
    await expect(answers).toHaveCount(2);
    const handed = answers.last();
    await expect(handed.locator(".body")).toHaveText("Handed off to a person.");
    await expect(handed.getByRole("button", { name: "Correct this answer" })).toHaveCount(0);
    // The answer before it can still be corrected.
    await expect(answers.first().getByRole("button", { name: "Correct this answer" })).toHaveCount(1);
    // Its details say so too.
    await handed.getByRole("button", { name: "Details" }).click();
    await expect(page.locator("dialog[open]")).toContainText("Handed off to a person.");
    await page.keyboard.press("Escape");

    // The conversation's transcript shows the same.
    await openPage(page, "conversations");
    await page.getByRole("button", { name: question }).first().click();
    const turns = page.locator("dialog[open]").last().locator(".msg");
    await expect(turns).toHaveCount(4);
    await expect(turns.nth(3).locator(".body")).toHaveText("Handed off to a person.");
    await expect(turns.nth(3).getByRole("button", { name: "Correct this answer" })).toHaveCount(0);
    await expect(turns.nth(1).getByRole("button", { name: "Correct this answer" })).toHaveCount(1);
  } finally {
    await adminApi(page, "PATCH", `/assistants/${assistantId}`, { handoff });
  }
});

test("creates a knowledge source and finds it in the list", async ({ page }) => {
  await signIn(page);
  await openPage(page, "knowledge");
  const name = `Shipping policy ${Date.now()}`;
  await page.getByRole("button", { name: "Add knowledge" }).click();
  const dialog = page.locator("dialog[open]");
  await dialog.getByLabel("Name").fill(name);
  await dialog.getByLabel("Type").selectOption("manual");
  await dialog.getByRole("button", { name: "Add", exact: true }).click();
  await expect(page.locator("dialog[open]")).toHaveCount(0);
  await expect(page.locator("main")).toContainText(name);
});

test("saves a source's description, shows it again when editing, and removes it", async ({ page }) => {
  await signIn(page);
  await openPage(page, "knowledge");
  const name = `Offices ${Date.now()}`;
  const description = "Offices: opening hours, addresses and phone numbers.";
  const edit = async () => {
    await page.locator("tr", { hasText: name }).getByRole("button", { name: "Edit" }).click();
    return page.locator("dialog[open]");
  };
  await page.getByRole("button", { name: "Add knowledge" }).click();
  const dialog = page.locator("dialog[open]");
  await dialog.getByLabel("Name").fill(name);
  await dialog.getByLabel("Type").selectOption("manual");
  await dialog.getByLabel("Description").fill(description);
  await dialog.getByRole("button", { name: "Add", exact: true }).click();
  await expect(page.locator("dialog[open]")).toHaveCount(0);
  let form = await edit();
  await expect(form.getByLabel("Description")).toHaveValue(description);
  await form.getByLabel("Description").fill("");
  await form.getByRole("button", { name: "Save" }).click();
  await expect(page.locator("dialog[open]")).toHaveCount(0);
  form = await edit();
  await expect(form.getByLabel("Description")).toHaveValue("");
});

test("saves an API source's date order and shows it again when editing", async ({ page }) => {
  await signIn(page);
  await openPage(page, "knowledge");
  const name = `News API ${Date.now()}`;
  await page.getByRole("button", { name: "Add knowledge" }).click();
  const dialog = page.locator("dialog[open]");
  await dialog.getByLabel("Name").fill(name);
  await dialog.getByLabel("Type").selectOption("api");
  await dialog.getByRole("textbox", { name: "URL", exact: true }).fill("https://example.com/api/news");
  await dialog.getByLabel("Title field (required)").fill("title");
  await dialog.getByLabel("Content fields (required)").fill("body");
  await expect(dialog.getByLabel("Date order")).toHaveValue("dmy");
  await dialog.getByLabel("Date order").selectOption("mdy");
  await dialog.getByRole("button", { name: "Add", exact: true }).click();
  await expect(page.locator("dialog[open]")).toHaveCount(0);
  await page.locator("tr", { hasText: name }).getByRole("button", { name: "Edit" }).click();
  await expect(page.locator("dialog[open]").getByLabel("Date order")).toHaveValue("mdy");
});

test("accepts a shorter API list after showing what it removes", async ({ page, request, browser }) => {
  // Six real syncs, two of them against an API that answers in 3 seconds (about 25 seconds in all).
  test.slow();
  // A test API on this machine: six decisions, then two (the others removed, as the law asks after a while).
  let list = Array.from({ length: 6 }, (_, i) => ({ id: i + 1, name: `Delibera ${i + 1}`, text: `Testo della delibera numero ${i + 1}, pubblicata all'albo.` }));
  let delay = 0;
  const testApi = createServer((_, res) => setTimeout(() => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: list })), delay));
  await new Promise((resolve) => testApi.listen(0, "127.0.0.1", resolve));
  const headers = { authorization: `Bearer ${seed().adminKey}` };
  const name = `Albo API ${Date.now()}`;
  const read = async (id) => (await request.get(`/v1/admin/sources/${id}`, { headers })).json();
  const synced = async (id) => {
    await expect.poll(async () => (await read(id)).status, { timeout: 20_000 }).toMatch(/^(succeeded|failed)$/);
    return read(id);
  };
  const config = { itemsPath: "data", fields: { id: "id", title: "name", body: "text" }, pagination: { type: "none" } };
  const created = await request.post("/v1/admin/sources", { headers, data: { name, type: "api", url: `http://127.0.0.1:${testApi.address().port}/albo`, config } });
  expect(created.status()).toBe(201);
  const { id } = await created.json();
  try {
    expect(await synced(id)).toMatchObject({ status: "succeeded", documentCount: 6, shorterList: null });
    list = list.slice(0, 2);
    expect((await request.post(`/v1/admin/sources/${id}/sync`, { headers })).status()).toBe(202);
    expect((await synced(id)).shorterList).toMatchObject({ items: 2, lastComplete: 6, toRemove: 4 });

    await signIn(page);
    await openPage(page, "knowledge");
    const row = page.locator("tr", { hasText: name });
    const accept = row.getByRole("button", { name: "Accept the shorter list" });
    // Only the source whose last sync refused its list offers it, under a line that says why.
    await expect(page.getByRole("button", { name: "Accept the shorter list" })).toHaveCount(1);
    await expect(row.locator('td[data-label="Status"]')).toContainText("The API lists 2 of 6 items: nothing was removed.");
    await accept.click();
    const dialog = page.locator("dialog[open]");
    await expect(dialog.locator("p").first()).toHaveText("The API now lists 2 items; its last complete sync listed 6. The next sync removes the documents it no longer lists.");
    await expect(dialog).toContainText("4 documents will be removed.");
    await expect(dialog.getByRole("listitem")).toHaveText(["Delibera 3", "Delibera 4", "Delibera 5", "Delibera 6"]);
    await expect(dialog).toContainText("when data must be removed by law");
    await expect(dialog).toContainText("Exactly these documents are removed, or none: none if by then the sync would remove different ones, or cannot read the API in full.");
    await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
    await expectAccessible(page);
    // Cancel changes nothing.
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(page.locator("dialog[open]")).toHaveCount(0);
    expect(await read(id)).toMatchObject({ status: "succeeded", documentCount: 6 });

    // Read-only roles see the line, and are not offered the action.
    const viewer = await browser.newPage();
    await signInAs(viewer, "viewer");
    await openPage(viewer, "knowledge");
    await expect(viewer.locator("tr", { hasText: name }).locator('td[data-label="Status"]')).toContainText("The API lists 2 of 6 items: nothing was removed.");
    await expect(viewer.getByRole("button", { name: "Accept the shorter list" })).toHaveCount(0);
    await viewer.close();

    /**
     * The acceptance was not sent and nothing is left to accept: a calm notice (not an error) under the dialog's own
     * title, with one Close.
     */
    const nothingToAccept = async (title, text) => {
      await expect(dialog.getByRole("heading")).toHaveText(title);
      await expect(dialog).toHaveAccessibleName(title);
      await expect(dialog).toHaveAccessibleDescription(text);
      await expect(dialog.getByRole("status")).toHaveText(text);
      await expect(dialog.locator(".notice.error")).toHaveCount(0);
      await expect(dialog.getByRole("listitem")).toHaveCount(0);
      await expect(dialog.getByRole("button")).toHaveText(["Close"]);
      await expect(dialog.getByRole("button", { name: "Close" })).toBeFocused();
      await expectAccessible(page);
      await dialog.getByRole("button", { name: "Close" }).click();
      await expect(page.locator("dialog[open]")).toHaveCount(0);
    };
    const underWay = "Your acceptance was not sent. If someone else accepted this list, the sync under way may remove the documents shown. Check the source when it has ended.";
    const decisions = (...ids) => ids.map((n) => ({ id: n, name: `Delibera ${n}`, text: `Testo della delibera numero ${n}, pubblicata all'albo.` }));
    // The server refuses those acceptances (409), which the browser logs.
    allowConsoleError(page, /status of 409 .*\/v1\/admin\/sources\/src_\w+\/sync$/);
    // A sync waiting to be tried again after a failed attempt: the source does not read as queued or running, and
    // only the server's reason says why. The browser gives the server's answer here.
    await page.route(
      /\/v1\/admin\/sources\/src_\w+\/sync$/,
      (route) => route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: { code: "conflict", message: "a sync of this source is already queued or running", details: { reason: "already_running" } } }) }),
      { times: 1 },
    );
    await accept.click();
    await dialog.getByRole("button", { name: "Accept and sync" }).click();
    await nothingToAccept("A sync is already under way", underWay);
    expect(await read(id)).toMatchObject({ status: "succeeded", documentCount: 6, shorterList: { items: 2, toRemove: 4 } });
    // Another sync started while the dialog was open, and is still under way when the acceptance arrives (it
    // refuses another list, as many items but other ones): nothing is accepted, and the console says why.
    delay = 3000;
    await accept.click();
    list = decisions(3, 4);
    expect((await request.post(`/v1/admin/sources/${id}/sync`, { headers })).status()).toBe(202);
    await dialog.getByRole("button", { name: "Accept and sync" }).click();
    await nothingToAccept("A sync is already under way", underWay);
    expect(await synced(id)).toMatchObject({ status: "succeeded", documentCount: 6, shorterList: { items: 2, toRemove: 4, titles: ["Delibera 1", "Delibera 2", "Delibera 5", "Delibera 6"] } });

    // A sync that listed everything again ended while the dialog was open: no list is refused now, so there is
    // nothing to accept, and the console says so.
    delay = 0;
    // Picking the page already open does not read it again: a reload does.
    await page.reload();
    await accept.click();
    list = decisions(1, 2, 3, 4, 5, 6);
    expect((await request.post(`/v1/admin/sources/${id}/sync`, { headers })).status()).toBe(202);
    expect(await synced(id)).toMatchObject({ status: "succeeded", documentCount: 6, shorterList: null });
    await dialog.getByRole("button", { name: "Accept and sync" }).click();
    await nothingToAccept("No list to accept", "The list changed meanwhile: your acceptance was not sent. Close this window to see the source as it is now.");
    await expect(accept).toHaveCount(0);

    // Another sync refused another list while the dialog was open, and ended before the acceptance arrived: the
    // list read is not the one refused now (its id), so nothing is accepted, and the dialog shows the new one.
    list = decisions(3, 4);
    expect((await request.post(`/v1/admin/sources/${id}/sync`, { headers })).status()).toBe(202);
    expect((await synced(id)).shorterList).toMatchObject({ items: 2, toRemove: 4 });
    await page.reload();
    await accept.click();
    await expect(dialog.getByRole("listitem")).toHaveText(["Delibera 1", "Delibera 2", "Delibera 5", "Delibera 6"]);
    list = decisions(5, 6);
    expect((await request.post(`/v1/admin/sources/${id}/sync`, { headers })).status()).toBe(202);
    expect((await synced(id)).shorterList).toMatchObject({ items: 2, toRemove: 4, titles: ["Delibera 1", "Delibera 2", "Delibera 3", "Delibera 4"] });
    await dialog.getByRole("button", { name: "Accept and sync" }).click();
    await expect(dialog.getByRole("status")).toHaveText("The list changed meanwhile: your acceptance was not sent. Check the new one.");
    await expect(dialog.locator(".notice.error")).toHaveCount(0);
    await expect(dialog.getByRole("listitem")).toHaveText(["Delibera 1", "Delibera 2", "Delibera 3", "Delibera 4"]);
    await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
    await expectAccessible(page);
    expect(await read(id)).toMatchObject({ status: "succeeded", documentCount: 6 });

    // Confirmed in the same dialog: one sync with the list shown accepted removes the four the API no longer lists.
    // The API answers slowly, so the list shows that sync under way: the action and its line are not shown meanwhile.
    delay = 3000;
    await dialog.getByRole("button", { name: "Accept and sync" }).click();
    await expect(page.locator("dialog[open]")).toHaveCount(0);
    await expect(row.locator('td[data-label="Status"] .badge')).toHaveText(/^(queued|updating)$/);
    expect(await accept.count()).toBe(0);
    await expect(row.locator('td[data-label="Status"]')).not.toContainText("nothing was removed");
    await expect(row.locator('td[data-label="Documents"]')).toHaveText("2", { timeout: 20_000 });
    await expect(row.locator('td[data-label="Status"] .badge')).toHaveText("up to date");
    await expect(accept).toHaveCount(0);
    expect(await read(id)).toMatchObject({ status: "succeeded", lastError: null, documentCount: 2, shorterList: null });
  } finally {
    await request.delete(`/v1/admin/sources/${id}`, { headers });
    testApi.close();
  }
});

test("counts a refused API list in the singular and the plural, in the console's language", async ({ page, request, browser }) => {
  // Twelve syncs and eighteen dialogs in three languages.
  test.slow();
  // A test API per source: what each one lists now.
  const lists = {};
  const decisions = (n, from = 1) => Array.from({ length: n }, (_, i) => ({ id: from + i, name: `Delibera ${from + i}`, text: `Testo della delibera numero ${from + i}, pubblicata all'albo.` }));
  const testApi = createServer((req, res) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: lists[req.url.slice(1)] ?? [] })));
  await new Promise((resolve) => testApi.listen(0, "127.0.0.1", resolve));
  const headers = { authorization: `Bearer ${seed().adminKey}` };
  const read = async (id) => (await request.get(`/v1/admin/sources/${id}`, { headers })).json();
  const synced = async (id) => {
    await expect.poll(async () => (await read(id)).status, { timeout: 20_000 }).toMatch(/^(succeeded|failed)$/);
    return read(id);
  };
  const config = { itemsPath: "data", fields: { id: "id", title: "name", body: "text" }, pagination: { type: "none" } };
  const stamp = Date.now();
  const ids = [];
  /**
   * A source whose API listed `before` items, then `after`: its last sync refused the list. With `changed`, its settings
   * (the item limit) changed in between: the list is measured against the documents the source holds.
   */
  const refused = async (key, before, after, changed = false) => {
    lists[key] = decisions(before);
    const created = await request.post("/v1/admin/sources", { headers, data: { name: `Plurals ${key} ${stamp}`, type: "api", url: `http://127.0.0.1:${testApi.address().port}/${key}`, config } });
    expect(created.status()).toBe(201);
    const { id } = await created.json();
    ids.push(id);
    await synced(id);
    if (changed) expect((await request.patch(`/v1/admin/sources/${id}`, { headers, data: { maxPages: 300 } })).status()).toBe(200);
    lists[key] = decisions(after);
    expect((await request.post(`/v1/admin/sources/${id}/sync`, { headers })).status()).toBe(202);
    return (await synced(id)).shorterList;
  };
  try {
    // One item listed, six documents to remove (one more than the titles shown); two listed of nine, seven to remove;
    // none listed of one, one to remove.
    expect(await refused("one", 7, 1)).toMatchObject({ items: 1, lastComplete: 7, toRemove: 6 });
    expect(await refused("two", 9, 2)).toMatchObject({ items: 2, lastComplete: 9, toRemove: 7 });
    expect(await refused("none", 1, 0)).toMatchObject({ items: 0, lastComplete: 1, toRemove: 1 });
    // The same after a change of the settings: measured against the documents the source holds.
    expect(await refused("heldone", 7, 1, true)).toMatchObject({ items: 1, lastComplete: 7, held: true, toRemove: 6 });
    expect(await refused("heldtwo", 9, 2, true)).toMatchObject({ items: 2, lastComplete: 9, held: true, toRemove: 7 });
    expect(await refused("heldnone", 1, 0, true)).toMatchObject({ items: 0, lastComplete: 1, held: true, toRemove: 1 });
    const expectations = {
      en: {
        one: ["The API lists 1 of 7 items: nothing was removed.", "The API now lists 1 item; its last complete sync listed 7.", "6 documents will be removed.", "and 1 more"],
        two: ["The API lists 2 of 9 items: nothing was removed.", "The API now lists 2 items; its last complete sync listed 9.", "7 documents will be removed.", "and 2 more"],
        none: ["The API no longer lists any item (there was 1): nothing was removed.", "The API now lists no items; its last complete sync listed 1.", "1 document will be removed.", null],
        heldone: ["The API lists 1 item; the source holds 7 documents: nothing was removed.", "The API now lists 1 item; the source holds 7 documents.", "6 documents will be removed.", "and 1 more"],
        heldtwo: ["The API lists 2 items; the source holds 9 documents: nothing was removed.", "The API now lists 2 items; the source holds 9 documents.", "7 documents will be removed.", "and 2 more"],
        heldnone: ["The API no longer lists any item; the source holds 1 document: nothing was removed.", "The API now lists no items; the source holds 1 document.", "1 document will be removed.", null],
      },
      it: {
        one: ["L'API elenca 1 elemento su 7: non è stato eliminato nulla.", "L'API ora elenca 1 elemento; l'ultimo aggiornamento completo ne elencava 7.", "Verranno eliminati 6 documenti.", "e un altro"],
        two: ["L'API elenca 2 elementi su 9: non è stato eliminato nulla.", "L'API ora elenca 2 elementi; l'ultimo aggiornamento completo ne elencava 9.", "Verranno eliminati 7 documenti.", "e altri 2"],
        none: ["L'API non elenca più alcun elemento (prima ne elencava 1): non è stato eliminato nulla.", "L'API ora non elenca alcun elemento; l'ultimo aggiornamento completo ne elencava 1.", "Verrà eliminato 1 documento.", null],
        heldone: ["L'API elenca 1 elemento; la fonte contiene 7 documenti: non è stato eliminato nulla.", "L'API ora elenca 1 elemento; la fonte contiene 7 documenti.", "Verranno eliminati 6 documenti.", "e un altro"],
        heldtwo: ["L'API elenca 2 elementi; la fonte contiene 9 documenti: non è stato eliminato nulla.", "L'API ora elenca 2 elementi; la fonte contiene 9 documenti.", "Verranno eliminati 7 documenti.", "e altri 2"],
        heldnone: ["L'API non elenca più alcun elemento; la fonte contiene 1 documento: non è stato eliminato nulla.", "L'API ora non elenca alcun elemento; la fonte contiene 1 documento.", "Verrà eliminato 1 documento.", null],
      },
      zh: {
        one: ["API 只列出了 7 个条目中的 1 个：未删除任何内容。", "API 现在列出 1 个条目，上次完整同步时为 7 个。", "将删除 6 个文档。", "以及另外 1 个"],
        two: ["API 只列出了 9 个条目中的 2 个：未删除任何内容。", "API 现在列出 2 个条目，上次完整同步时为 9 个。", "将删除 7 个文档。", "以及另外 2 个"],
        none: ["API 已不再列出任何条目（之前有 1 个）：未删除任何内容。", "API 现在没有列出任何条目，上次完整同步时为 1 个。", "将删除 1 个文档。", null],
        heldone: ["API 只列出了 1 个条目，此来源有 7 个文档：未删除任何内容。", "API 现在列出 1 个条目，此来源有 7 个文档。", "将删除 6 个文档。", "以及另外 1 个"],
        heldtwo: ["API 只列出了 2 个条目，此来源有 9 个文档：未删除任何内容。", "API 现在列出 2 个条目，此来源有 9 个文档。", "将删除 7 个文档。", "以及另外 2 个"],
        heldnone: ["API 已不再列出任何条目，此来源有 1 个文档：未删除任何内容。", "API 现在没有列出任何条目，此来源有 1 个文档。", "将删除 1 个文档。", null],
      },
    };
    for (const [lang, sources] of Object.entries(expectations)) {
      const p = lang === "en" ? page : await browser.newPage();
      await signIn(p, { lang });
      await openPage(p, "knowledge");
      for (const [key, [line, headline, count, more]] of Object.entries(sources)) {
        const row = p.locator("tr", { hasText: `Plurals ${key} ${stamp}` });
        const status = row.locator("td").nth(2);
        await expect(status).toContainText(line);
        await status.locator("button").click();
        const dialog = p.locator("dialog[open]");
        await expect(dialog.locator("p").first()).toContainText(headline);
        await expect(dialog).toContainText(count);
        const items = dialog.getByRole("listitem");
        if (more) await expect(items.last()).toHaveText(more);
        else await expect(items).toHaveCount(1);
        await p.keyboard.press("Escape");
        await expect(p.locator("dialog[open]")).toHaveCount(0);
      }
      if (p !== page) await p.close();
    }
  } finally {
    for (const id of ids) await request.delete(`/v1/admin/sources/${id}`, { headers });
    testApi.close();
  }
});

test("words a sitemap's shorter list and a read stopped at the page limit in the console's language", async ({ page, request, browser }) => {
  // Four real syncs against a site on this machine, then the same pages in three languages.
  test.slow();
  // A municipality's site: a sitemap of six news pages (then two), offices linked from its home page, and a robots.txt
  // that lists a sitemap answering an error.
  let listed = [1, 2, 3, 4, 5, 6];
  let heldListed = [1, 2, 3, 4, 5, 6];
  const site = createServer((req, res) => {
    const base = `http://127.0.0.1:${site.address().port}`;
    const html = (title, body) => res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><html><head><title>${title}</title></head><body><main><h1>${title}</h1>${body}</main></body></html>`);
    if (req.url === "/sitemap.xml") {
      return res.writeHead(200, { "content-type": "application/xml" }).end(`<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${listed.map((n) => `<url><loc>${base}/news/${n}</loc></url>`).join("")}</urlset>`);
    }
    if (req.url === "/sitemap-held.xml") {
      return res.writeHead(200, { "content-type": "application/xml" }).end(`<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${heldListed.map((n) => `<url><loc>${base}/news/${n}</loc></url>`).join("")}</urlset>`);
    }
    if (req.url === "/robots.txt") return res.writeHead(200, { "content-type": "text/plain" }).end(`User-agent: *\nSitemap: ${base}/site-map.xml\n`);
    if (req.url === "/site-map.xml") return res.writeHead(503).end("unavailable");
    const news = /^\/news\/(\d+)$/.exec(req.url);
    if (news) return html(`Notizia ${news[1]}`, `<p>Testo della notizia numero ${news[1]}, pubblicata sul sito del Comune.</p>`);
    if (req.url === "/site/") return html("Comune", `<p>La pagina iniziale del sito, con i suoi uffici.</p>${[1, 2, 3, 4].map((n) => `<a href="/site/ufficio-${n}">Ufficio ${n}</a>`).join(" ")}`);
    const office = /^\/site\/ufficio-(\d)$/.exec(req.url);
    if (office) return html(`Ufficio ${office[1]}`, `<p>Orari e contatti dell'ufficio numero ${office[1]} del Comune.</p>`);
    // Services: one of the pages the start page links answers an error, and two are too large to read whole.
    if (req.url === "/servizi/") return html("Servizi", `<p>I servizi del Comune per i cittadini.</p><a href="/servizi/anagrafe">Anagrafe</a> <a href="/servizi/tributi">Tributi</a> <a href="/servizi/albo">Albo</a> <a href="/servizi/bandi">Bandi</a>`);
    if (req.url === "/servizi/tributi") return res.writeHead(500).end("error");
    const register = /^\/servizi\/(albo|bandi)$/.exec(req.url);
    if (register) return html(register[1], `<p>Tutti gli atti pubblicati dal Comune, in una sola pagina.</p>${"<i></i>".repeat(100_001)}<a href="/servizi/atto-1">Atto 1</a>`);
    if (req.url === "/servizi/anagrafe") return html("Anagrafe", "<p>Carta d'identità, residenza e certificati: orari e documenti.</p>");
    res.writeHead(404).end();
  });
  await new Promise((resolve) => site.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${site.address().port}`;
  const headers = { authorization: `Bearer ${seed().adminKey}` };
  const read = async (id) => (await request.get(`/v1/admin/sources/${id}`, { headers })).json();
  const synced = async (id) => {
    await expect.poll(async () => (await read(id)).status, { timeout: 20_000 }).toMatch(/^(succeeded|failed)$/);
    return read(id);
  };
  const stamp = Date.now();
  const ids = [];
  const create = async (data) => {
    const created = await request.post("/v1/admin/sources", { headers, data });
    expect(created.status()).toBe(201);
    const { id } = await created.json();
    ids.push(id);
    return id;
  };
  try {
    const news = `Notizie ${stamp}`;
    const newsId = await create({ name: news, type: "sitemap", url: `${base}/sitemap.xml` });
    expect(await synced(newsId)).toMatchObject({ status: "succeeded", documentCount: 6 });
    listed = [1, 2];
    expect((await request.post(`/v1/admin/sources/${newsId}/sync`, { headers })).status()).toBe(202);
    expect(await synced(newsId)).toMatchObject({ documentCount: 6, shorterList: { items: 2, lastComplete: 6, toRemove: 4 } });
    // A sitemap whose page limit changed: its list is measured against the documents the source holds.
    const held = `Avvisi ${stamp}`;
    const heldId = await create({ name: held, type: "sitemap", url: `${base}/sitemap-held.xml` });
    expect(await synced(heldId)).toMatchObject({ status: "succeeded", documentCount: 6 });
    expect((await request.patch(`/v1/admin/sources/${heldId}`, { headers, data: { maxPages: 100 } })).status()).toBe(200);
    heldListed = [1, 2];
    expect((await request.post(`/v1/admin/sources/${heldId}/sync`, { headers })).status()).toBe(202);
    expect(await synced(heldId)).toMatchObject({ documentCount: 6, shorterList: { items: 2, lastComplete: 6, held: true, toRemove: 4 } });
    const town = `Sito ${stamp}`;
    const townId = await create({ name: town, type: "website", url: `${base}/site/`, maxPages: 3 });
    expect(await synced(townId)).toMatchObject({
      status: "succeeded",
      documentCount: 3,
      syncNotes: [{ code: "sitemap_unread", params: { url: `${base}/site-map.xml` } }, { code: "page_limit", params: { limit: 3 } }],
    });
    const services = `Servizi ${stamp}`;
    const servicesId = await create({ name: services, type: "website", url: `${base}/servizi/` });
    expect(await synced(servicesId)).toMatchObject({
      status: "succeeded",
      syncNotes: [{ code: "sitemap_unread" }, { code: "pages_unread", params: { count: 1 } }, { code: "pages_cut", params: { count: 2, linked: 2, url: expect.stringMatching(/\/servizi\/(albo|bandi)$/) } }],
    });

    const expectations = {
      en: {
        list: "The sitemap lists 2 of 6 pages: nothing was removed.",
        held: "The sitemap lists 2 pages; the source holds 6 documents: nothing was removed.",
        note: "The last sync stopped at the page limit (3) with more pages found: nothing was removed. Raise Max pages or narrow the start address.",
        unread: "A sitemap the site lists could not be read: nothing was removed. Sync again later; if it keeps failing, ask whoever runs the site to fix the sitemap.",
        pages: "A page could not be read, so the pages linked only from it were not reached: nothing was removed. Sync again later; if it keeps happening, ask whoever runs the site why some pages do not open.",
        cut: "2 pages are too large to read whole: only their beginning is in the knowledge. The pages linked only from the rest of them were not reached, so nothing was removed. If the rest is needed, ask whoever runs the site to split the pages.",
        one: "One of them: ",
        health: [`The knowledge source "${town}" was read only in part`, "What to do: Raise Max pages or narrow the start address."],
        refused: (name) => `The knowledge source "${name}" lists much less than before`,
        badges: ["list to accept", "updated in part"],
      },
      it: {
        list: "La sitemap elenca 2 pagine su 6: non è stato eliminato nulla.",
        held: "La sitemap elenca 2 pagine; la fonte contiene 6 documenti: non è stato eliminato nulla.",
        note: "L'ultimo aggiornamento si è fermato al numero massimo di pagine (3) e ne ha trovate altre: non è stato eliminato nulla. Aumenta il numero massimo di pagine o scegli un indirizzo di partenza più specifico.",
        unread: "Non è stato possibile leggere una sitemap indicata dal sito: non è stato eliminato nulla. Aggiorna di nuovo più tardi; se continua a non riuscire, chiedi a chi gestisce il sito di correggere la sitemap.",
        pages: "Non è stato possibile leggere una pagina, quindi le pagine collegate solo da lì non sono state raggiunte: non è stato eliminato nulla. Aggiorna di nuovo più tardi; se continua a succedere, chiedi a chi gestisce il sito perché alcune pagine non si aprono.",
        cut: "2 pagine sono troppo grandi per essere lette per intero: nella base di conoscenza c'è solo la loro parte iniziale. Le pagine collegate solo dal resto di queste pagine non sono state raggiunte, quindi non è stato eliminato nulla. Se serve anche il resto, chiedi a chi gestisce il sito di dividere le pagine.",
        one: "Una di queste: ",
        health: [`La fonte «${town}» è stata letta solo in parte`, "Aumenta il numero massimo di pagine o scegli un indirizzo di partenza più specifico."],
        refused: (name) => `La fonte «${name}» elenca molto meno di prima`,
        badges: ["elenco da accettare", "aggiornata in parte"],
      },
      zh: {
        list: "站点地图只列出了 6 个页面中的 2 个：未删除任何内容。",
        held: "站点地图只列出了 2 个页面，此来源有 6 个文档：未删除任何内容。",
        note: "上次同步在达到页数上限（3）时停止，还发现了更多页面：未删除任何内容。请提高“最多页数”，或使用范围更小的起始地址。",
        unread: "无法读取网站列出的一个站点地图：未删除任何内容。请稍后重新同步；如果仍然失败，请联系网站管理员修复站点地图。",
        // Chinese has no singular: one page takes the sentence with the number.
        pages: "有 1 个页面无法读取，因此仅由其链接的页面未被访问：未删除任何内容。请稍后重新同步；如果仍然出现，请询问网站管理员为何页面无法打开。",
        cut: "有 2 个页面过大，无法完整读取：知识库中只有其开头部分。仅从其余部分链接的页面未被访问，因此未删除任何内容。如需其余内容，请联系网站管理员拆分相关页面。",
        one: "其中之一：",
        health: [`知识来源“${town}”只读取了一部分`, "请提高“最多页数”，或使用范围更小的起始地址。"],
        refused: (name) => `知识来源“${name}”列出的内容比之前少得多`,
        badges: ["列表待接受", "部分更新"],
      },
    };
    for (const [lang, t] of Object.entries(expectations)) {
      const p = lang === "en" ? page : await browser.newPage();
      await signIn(p, { lang });
      await openPage(p, "knowledge");
      await expect(p.getByRole("row").filter({ hasText: news })).toContainText(t.list);
      await expect(p.getByRole("row").filter({ hasText: held })).toContainText(t.held);
      const row = p.getByRole("row").filter({ hasText: town });
      await expect(row).toContainText(t.note);
      // The sitemap that could not be read, with its address.
      await expect(row).toContainText(`${t.unread}${base}/site-map.xml`);
      // The server's own words stay folded under the technical details.
      await expect(row.getByText("could not read the pages after the first 3")).toBeHidden();
      await expect(p.getByRole("row").filter({ hasText: services })).toContainText(t.pages);
      // The pages read in part, with the address of one of them, so that the site can be asked about that page.
      await expect(p.getByRole("row").filter({ hasText: services })).toContainText(`${t.cut}${t.one}${base}/servizi/`);
      // Synced, but not all of it: amber, as Overview says, not the green of a complete sync.
      await expect(p.getByRole("row").filter({ hasText: news }).locator(".badge.warn")).toHaveText(t.badges[0]);
      await expect(p.getByRole("row").filter({ hasText: held }).locator(".badge.warn")).toHaveText(t.badges[0]);
      await expect(row.locator(".badge.warn")).toHaveText(t.badges[1]);
      await expect(p.getByRole("row").filter({ hasText: services }).locator(".badge.warn")).toHaveText(t.badges[1]);
      if (lang === "it") {
        // Wide windows too: the lines under Status keep a reading width, and the names whole words (Arial, as on every machine).
        await p.addStyleTag({ content: "body{font-family:Arial,'Liberation Sans',sans-serif}" });
        for (const width of [1280, 1440]) {
          await p.setViewportSize({ width, height: 900 });
          const { rows } = await p.locator("section.page:not(.pending) table").first().evaluate(measureList);
          for (const r of rows.filter((x) => [news, held, town, services].includes(x.name))) {
            expect(r.cut.filter((w) => r.name.split(" ").includes(w)), `${r.name} at ${width}px`).toEqual([]);
            expect(r.width, `${r.name} at ${width}px`).toBeGreaterThanOrEqual(144);
          }
        }
        await p.setViewportSize({ width: 1280, height: 720 });
      }
      await openPage(p, "overview");
      // One alert per reason: the page limit's, and the sitemap's.
      const alerts = p.getByRole("listitem").filter({ hasText: t.health[0] });
      await expect(alerts).toHaveCount(2);
      await expect(alerts.filter({ hasText: t.health[1] })).toHaveCount(1);
      await expect(alerts.filter({ hasText: t.unread.split(/(?<=[:：]) ?/)[0] })).toHaveCount(1);
      // A refused list is in the health too, worded as under its status.
      await expect(p.getByRole("listitem").filter({ hasText: t.refused(news) })).toContainText(t.list);
      await expect(p.getByRole("listitem").filter({ hasText: t.refused(held) })).toContainText(t.held);
      if (p !== page) await p.close();
    }

    // The readiness check of a widget whose assistant uses them: advice naming them, nothing blocking.
    const made = await request.post("/v1/admin/assistants", { headers, data: { name: `Readiness ${stamp}`, sourceIds: [newsId, townId] } });
    expect(made.status(), await made.text()).toBe(201);
    const assistant = await made.json();
    const created = await request.post("/v1/admin/widgets", { headers, data: { name: `Readiness ${stamp}`, assistantId: assistant.id, allowedOrigins: ["https://www.example.com"] } });
    expect(created.status(), await created.text()).toBe(201);
    const { widget } = await created.json();
    try {
      await page.goto(`/admin/#/widgets?readiness=${widget.id}`);
      const item = page.locator('dialog[open] [data-check="sources"]');
      await expect(item).toContainText("Advice");
      await expect(item).toContainText(`Source read only in part: ${town}. Knowledge says why and what to do.`);
      await expect(item).toContainText(`A much shorter list waits to be accepted: ${news}. Accept it in Knowledge only if the source really lists less now.`);
      await page.keyboard.press("Escape");
      // Two of each: said in the plural.
      expect((await request.patch(`/v1/admin/assistants/${assistant.id}`, { headers, data: { sourceIds: [newsId, heldId, townId, servicesId] } })).status()).toBe(200);
      await page.goto(`/admin/#/widgets?readiness=${widget.id}`);
      await expect(item).toContainText(/Sources read only in part: (.+), (.+)\. Knowledge says why and what to do\./);
      await expect(item).toContainText(town);
      await expect(item).toContainText(services);
      await expect(item).toContainText(/Much shorter lists wait to be accepted: .+\. Accept each in Knowledge only if its source really lists less now\./);
      await expect(item).toContainText(held);
      await page.keyboard.press("Escape");
    } finally {
      await request.delete(`/v1/admin/widgets/${widget.id}`, { headers });
      await request.delete(`/v1/admin/assistants/${assistant.id}`, { headers });
    }

    // A sync that failed after refusing a list: red, as failed, not the amber of a list to accept (the list stays to accept).
    await withTestDatabase((sql) => sql`UPDATE knowledge_sources SET status = 'failed', last_error = 'the sitemap answered HTTP 503' WHERE id = ${heldId}`);
    expect(await read(heldId)).toMatchObject({ status: "failed", shorterList: { items: 2 } });
    await openPage(page, "knowledge");
    await expect(page.getByRole("row").filter({ hasText: held }).locator(".badge.bad")).toHaveText("update failed");
    await expect(page.getByRole("row").filter({ hasText: held }).locator(".badge.warn")).toHaveCount(0);

    // Accepted after reading what it removes: the sitemap's own words, then exactly the four pages it no longer lists go.
    await openPage(page, "knowledge");
    await page.getByRole("row").filter({ hasText: news }).getByRole("button", { name: "Accept the shorter list" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByText("The sitemap now lists 2 pages; its last complete sync listed 6. The next sync removes the documents it no longer lists.")).toBeVisible();
    await expect(dialog).toContainText("4 documents will be removed.");
    await expect(dialog.getByRole("listitem")).toHaveText(["Notizia 3", "Notizia 4", "Notizia 5", "Notizia 6"]);
    await expect(dialog).toContainText("Accept it only if the site really lists fewer pages now, for example after old pages were taken down on purpose.");
    await expect(dialog).toContainText("Exactly these documents are removed, or none: none if by then the sync would remove different ones, or cannot read the whole list.");
    await expectAccessible(page);
    await dialog.getByRole("button", { name: "Accept and sync" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(await synced(newsId)).toMatchObject({ status: "succeeded", documentCount: 2, shorterList: null });
    // Read in full: green again (read anew: the page drawn as the dialog closed may predate the sync).
    await page.reload();
    await openPage(page, "knowledge");
    await expect(page.getByRole("row").filter({ hasText: news }).locator(".badge.ok")).toHaveText("up to date");
    await expect(page.getByRole("row").filter({ hasText: news }).locator(".badge.warn")).toHaveCount(0);
    // One page read in part: its address alone, without "One of them".
    await withTestDatabase((sql) => sql`UPDATE knowledge_sources SET sync_state = jsonb_set(sync_state, '{partial,notes}', ${sql.json([{ code: "pages_cut", params: { count: 1, linked: 1, url: `${base}/servizi/albo` } }])}) WHERE id = ${servicesId}`);
    await page.reload();
    await openPage(page, "knowledge");
    await expect(page.getByRole("row").filter({ hasText: services })).toContainText(
      `The pages linked only from the rest of it were not reached, so nothing was removed. If the rest is needed, ask whoever runs the site to split the page.${base}/servizi/albo`,
    );
    // Pages found gone that a read removed are not a part left unread (as Overview counts): green.
    await withTestDatabase((sql) => sql`UPDATE knowledge_sources SET sync_state = jsonb_set(sync_state, '{partial,notes}', '[{"code":"gone_removed","params":{"count":1}}]') WHERE id = ${servicesId}`);
    expect(await read(servicesId)).toMatchObject({ syncNotes: [{ code: "gone_removed" }] });
    await page.reload();
    await openPage(page, "knowledge");
    await expect(page.getByRole("row").filter({ hasText: services }).locator(".badge.ok")).toHaveText("up to date");
  } finally {
    for (const id of ids) await request.delete(`/v1/admin/sources/${id}`, { headers });
    site.close();
  }
});

/** The rows of a list (in the browser): words cut over two lines in the name and in addresses, widths, actions in view. */
function measureList(t) {
  const card = t.closest(".card");
  const box = card.getBoundingClientRect();
  // A word cut over two lines has rects on two lines. Addresses may break only between their pieces (text nodes).
  const cut = (node) =>
    [...node.data.matchAll(/\S+/g)]
      .filter((m) => {
        const range = document.createRange();
        range.setStart(node, m.index);
        range.setEnd(node, m.index + m[0].length);
        return new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size > 1;
      })
      .map((m) => m[0]);
  const texts = (el) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const out = [];
    for (let n = walker.nextNode(); n; n = walker.nextNode()) out.push(n);
    return out;
  };
  const rows = [...t.tBodies[0].rows].map((row) => {
    const name = row.cells[0].querySelector("strong").firstChild;
    const actions = row.querySelector("td.row").getBoundingClientRect();
    return {
      name: name.data,
      width: row.cells[0].getBoundingClientRect().width,
      cut: [...cut(name), ...[...row.querySelectorAll(".addr")].flatMap(texts).flatMap(cut)],
      actionsShown: actions.left >= box.left && actions.right <= box.right,
    };
  });
  return { rows, fits: card.scrollWidth <= card.clientWidth };
}

test("keeps lists readable when the window is not wide (Italian)", async ({ page, request }) => {
  // A widget allowed on long addresses, removed at the end.
  const headers = { authorization: `Bearer ${seed().adminKey}` };
  const [assistant] = await (await request.get("/v1/admin/assistants", { headers })).json();
  const created = await request.post("/v1/admin/widgets", {
    headers,
    data: { name: "Sito istituzionale per i cittadini", assistantId: assistant.id, allowedOrigins: ["https://sportellotelematico.comune.example.org", "https://prenotazioni.comune.example.org"] },
  });
  expect(created.status()).toBe(201);
  const { widget } = await created.json();
  try {
    await signIn(page, { lang: "it" });
    // The same text widths on every machine (Liberation Sans has Arial's), so whether a list fits does not depend on the system font.
    await page.addStyleTag({ content: "body{font-family:Arial,'Liberation Sans',sans-serif}" });
    // Narrow windows: the menu beside the page, then the menu as a drawer. The list must fit (no sideways scroll) where it is checked.
    for (const [view, widths, fitsAt] of [["knowledge", [1280, 1000, 800, 700], [1280, 1000]], ["widgets", [800, 700], [800, 700]]]) {
      await page.setViewportSize({ width: 1280, height: 900 });
      await openPage(page, view);
      for (const width of widths) {
        await page.setViewportSize({ width, height: 900 });
        const { rows, fits } = await page.locator("section.page:not(.pending) table").first().evaluate(measureList);
        expect(rows.length).toBeGreaterThan(0);
        for (const row of rows) {
          expect(row.cut, `${row.name} at ${width}px`).toEqual([]);
          expect(row.width, `${row.name} at ${width}px`).toBeGreaterThanOrEqual(144);
          expect(row.actionsShown, `actions of ${row.name} at ${width}px`).toBe(true);
        }
        // Buttons, column names and addresses wrap instead of widening the list.
        if (fitsAt.includes(width)) expect(fits, `${view} fits at ${width}px`).toBe(true);
      }
    }
  } finally {
    await request.delete(`/v1/admin/widgets/${widget.id}`, { headers });
  }
});

test("names the model of an answer in words, keeps long values inside their cards, and a long e-mail on one line in the menu (Italian)", async ({ page, request }) => {
  const headers = { authorization: `Bearer ${seed().adminKey}` };
  // A model of its own alias, which no assistant uses: never called. Its name is shown as text, never as markup.
  const connName = "Server <b>del</b> Comune & Co";
  const created = await request.post("/v1/admin/model-connections", {
    headers,
    data: { name: connName, provider: "anthropic", model: "claude-haiku-5-5", apiKey: "sk-ant-e2e-not-a-real-key-0123456789", aliases: ["details"] },
  });
  expect(created.status()).toBe(201);
  const conn = await created.json();
  const question = "A che ora apre l'ufficio tributi?";
  // A user whose e-mail is longer than the menu is wide.
  await signInAs(page, "admin", { lang: "it" });
  await page.addStyleTag({ content: "body{font-family:Arial,'Liberation Sans',sans-serif}" });
  const runId = await page.evaluate(
    async ([widgetId, question]) => {
      const post = (path, body, token) =>
        fetch(path, { method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) }).then((r) => r.json());
      const { token } = await post("/v1/sessions", { widgetId, anonymousId: "e2e-answer-details-visitor-0001" });
      const conv = await post("/v1/conversations", {}, token);
      const { run } = await post(`/v1/conversations/${conv.id}/runs`, { content: question }, token);
      for (let i = 0; i < 100; i++) {
        const { status } = await fetch(`/v1/runs/${run.id}`, { headers: { authorization: `Bearer ${token}` } }).then((x) => x.json());
        if (status === "completed") return run.id;
        await new Promise((ok) => setTimeout(ok, 100));
      }
      throw new Error(`run ${run.id} did not complete`);
    },
    [seed().widgetId, question],
  );
  // As if that model had written a long answer.
  await withTestDatabase(
    (sql) => sql`UPDATE runs SET deployment_id = ${conn.id}, input_tokens = 12345678, output_tokens = 987654, first_token_ms = 123456,
      finished_at = coalesce(started_at, created_at) + interval '754 seconds' WHERE id = ${runId}`,
  );

  // The menu's footer: one line, cut with an ellipsis, the whole e-mail in the title and in the text read out.
  const name = page.locator(".side .who .name");
  const email = (await name.textContent()) ?? "";
  expect(email).toMatch(/@example\.com$/);
  const footer = await name.evaluate((el) => ({ cut: el.scrollWidth > el.clientWidth, lines: Math.round(el.clientHeight / parseFloat(getComputedStyle(el).lineHeight)), ellipsis: getComputedStyle(el).textOverflow }));
  expect(footer).toEqual({ cut: true, lines: 1, ellipsis: "ellipsis" });
  await expect(page.locator(".side summary.who")).toHaveAttribute("title", email);

  const details = page.getByRole("dialog", { name: "Dettagli della risposta" });
  const open = async () => {
    await openPage(page, "conversations");
    await page.getByRole("button", { name: question }).first().click();
    await page.locator("dialog[open]").last().getByRole("button", { name: "Dettagli" }).click();
    await expect(details).toBeVisible();
    // Each card: its label, then the lines of its value; whether it scrolls sideways; its row, and how far below its
    // label its value starts.
    return details.locator(".stat").evaluateAll((els) =>
      els.map((el) => {
        const [label, value] = [el.querySelector(".k"), el.firstElementChild];
        return {
          text: [label, ...value.children].map((x) => x.textContent).join(" | "),
          sideways: el.scrollWidth > el.clientWidth,
          row: Math.round(el.getBoundingClientRect().top),
          under: Math.round(value.getBoundingClientRect().top - label.getBoundingClientRect().bottom),
        };
      }),
    );
  };
  const modelCard = details.locator(".stat", { hasText: "Modello" });
  const close = async () => {
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
  };
  try {
    // The model by its name, then its service and the connection's name; the alias and the deployment's id only in the tooltip.
    const cards = await open();
    expect(cards.filter((c) => c.sideways)).toEqual([]);
    const model = cards.find((c) => c.text.startsWith("Modello"));
    expect(model?.text).toBe(`Modello | claude-haiku-5-5 | Anthropic · ${connName}`);
    await expect(modelCard.locator("b")).toHaveCount(0);
    // The tooltip is the whole card's, label and padding included.
    await expect(modelCard).toHaveAttribute("title", `standard → ${conn.id}`);
    expect(cards.map((c) => c.text)).toContain("Token in entrata / in uscita | 12.345.678 / 987.654");
    // Each value starts right under its label, also beside the model's card, which holds a second line.
    expect(cards.filter((c) => c.row === model.row).length).toBeGreaterThan(1);
    expect([...new Set(cards.map((c) => c.under))]).toEqual([model.under]);
    await close();
  } finally {
    await request.delete(`/v1/admin/model-connections/${conn.id}`, { headers });
  }
  // Disconnected since: no longer configured, with its id, wrapped inside the card.
  const cards = await open();
  expect(cards.filter((c) => c.sideways)).toEqual([]);
  expect(cards.find((c) => c.text.startsWith("Modello"))?.text).toBe(`Modello | Non più configurato | ${conn.id}`);
  await close();
  // No model answered (a request for a person handed over at once): none named, the alias asked for in the tooltip.
  await withTestDatabase((sql) => sql`UPDATE runs SET deployment_id = NULL WHERE id = ${runId}`);
  expect((await open()).find((c) => c.text.startsWith("Modello"))?.text).toBe("Modello | —");
  await expect(modelCard).toHaveAttribute("title", "standard");
});

test("switches the console language and keeps it after a reload", async ({ page }) => {
  await signIn(page);
  await page.locator("summary.who").click();
  await page.locator(".account-menu select[aria-label='Language']").selectOption("it");
  await expect(page.locator('.nav [data-view="overview"]')).toHaveText("Panoramica");
  await page.reload();
  await expect(page.locator('.nav [data-view="overview"]')).toHaveText("Panoramica");
});

test("speaks the installation's language when neither a saved choice nor the browser gives one", async ({ browser }) => {
  // A browser in a language the console does not have, on an installation whose language it has.
  const context = await browser.newContext({ locale: "de-DE" });
  const page = await context.newPage();
  await page.route("**/auth/brand", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), language: "it" } });
  });
  await page.goto("/admin/");
  await expect(page.locator("html")).toHaveAttribute("lang", "it");
  await expect(page.locator('form:has(input[name="adminKey"]) button[type="submit"]')).toHaveText("Accedi con la chiave");
  // A choice made on the sign-in page wins from then on.
  await page.locator(".login-lang select").selectOption("en");
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await expect(page.locator('form:has(input[name="adminKey"]) button[type="submit"]')).toHaveText("Sign in with key");
  await context.close();
});

test("starts in English when the installation's language does not come within 3 seconds", async ({ browser }) => {
  // A first visit from a browser in a language the console does not have, and the request for the installation's
  // language never answered: the sign-in page still shows.
  const context = await browser.newContext({ locale: "de-DE" });
  const page = await context.newPage();
  await page.route("**/auth/brand", () => {});
  await page.goto("/admin/");
  await expect(page.locator('form:has(input[name="adminKey"]) button[type="submit"]')).toHaveText("Sign in with key", { timeout: 6000 });
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await context.close();
});

test("signs out", async ({ page }) => {
  await signIn(page);
  await page.locator("summary.who").click();
  await page.getByRole("button", { name: "Sign out" }).click();
  // The sign-in page: the password form, or the key form while nobody has a password yet.
  await expect(page.locator('.login input[autocomplete="current-password"], .login input[name="adminKey"]').first()).toBeVisible();
  await expect(page.locator(".nav")).toHaveCount(0);
});

test("says which saved key cannot be read and where to enter it again", async ({ page }) => {
  const created = await page.request.post("/v1/admin/model-connections", {
    headers: { authorization: `Bearer ${seed().adminKey}` },
    data: { name: "Restored model", provider: "openai-compatible", baseUrl: "https://models.example.com/v1", model: "big", apiKey: "sk-e2e-0123456789" },
  });
  expect(created.status()).toBe(201);
  await storeUnreadableSecret("model_connections", "api_key_enc", (await created.json()).id);
  await signIn(page);

  // The overview names it and links to the page where it is entered again.
  const main = page.locator("main");
  await expect(main).toContainText("AI models whose saved key cannot be read (they do not answer): Restored model");
  await expect(main).toContainText("SECRET_KEY_PREVIOUS");
  await main.getByRole("link", { name: "AI models" }).first().click();
  await expect(page).toHaveURL(/#\/models/);
  await expect(page.locator("section.page:not(.pending) .loading")).toHaveCount(0);

  // The list and the form say so; the test says so without calling the server.
  const row = main.locator("tr", { hasText: "Restored model" });
  await expect(row.locator(".badge.bad")).toHaveText("Key not readable");
  await expect(row).toContainText("Enter it again with Edit.");
  // It does not answer, so the order of its alias lists it apart.
  const keyless = main.locator(".chain .badge.warn", { hasText: "key not readable" });
  await expect(keyless).toHaveCount(1);
  await row.getByRole("button", { name: "Edit" }).click();
  const dialog = page.locator("dialog[open]");
  await expect(dialog.locator(".hint .bad")).toHaveText("Key not readable: enter it again.");
  await dialog.getByRole("button", { name: "Test the connection" }).click();
  await expect(dialog.locator(".notice.error")).toContainText("Key not readable: enter it again.");
  await expectAccessible(page, { include: "dialog[open]" });

  // Entered again: the warning goes.
  await dialog.getByLabel("API key").fill("sk-e2e-new-0123456789");
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(page.locator("dialog[open]")).toHaveCount(0);
  await expect(row).toContainText("API key …6789");
  await expect(row).not.toContainText("Key not readable");
  await expect(keyless).toHaveCount(0);
  await row.getByRole("button", { name: "Disconnect" }).click();
  await page.locator("dialog[open]").getByRole("button", { name: "Disconnect" }).click();
  await expect(main).not.toContainText("Restored model");
});

test("says when a knowledge source that failed was never read, instead of saying that answers use its last copy", async ({ page }) => {
  const headers = { authorization: `Bearer ${seed().adminKey}` };
  // An address that cannot resolve: the first sync fails and nothing is ever read.
  const made = await page.request.post("/v1/admin/sources", { headers, data: { name: "Never read e2e", type: "website", url: "https://never-read.invalid/" } });
  expect(made.status(), await made.text()).toBe(201);
  const source = await made.json();
  try {
    const status = async () => (await (await page.request.get(`/v1/admin/sources/${source.id}`, { headers })).json()).status;
    await expect.poll(status, { timeout: 30_000 }).toBe("failed");
    await signIn(page);
    const alert = page.getByRole("listitem").filter({ hasText: 'The knowledge source "Never read e2e" could not be updated' });
    await expect(alert).toContainText("No page has been read: the assistant has no content from this source.");
    await expect(alert).not.toContainText("Answers use the last copy that was read.");
  } finally {
    await page.request.delete(`/v1/admin/sources/${source.id}`, { headers });
  }
});

test("shows the readiness check on Embed and after a save, and records a confirmation by hand", async ({ page }) => {
  const auth = { authorization: `Bearer ${seed().adminKey}` };
  const a = await (await page.request.post("/v1/admin/assistants", { headers: auth, data: { name: "Readiness e2e", followUps: false, queryRewrite: false } })).json();
  const created = await page.request.post("/v1/admin/widgets", { headers: auth, data: { assistantId: a.id, name: "Readiness e2e" } });
  expect(created.status()).toBe(201);
  const widgetId = (await created.json()).widget.id;
  await signIn(page);
  await openPage(page, "widgets");
  const row = page.locator("main tr", { hasText: "Readiness e2e" });
  await row.getByRole("button", { name: "Embed" }).click();
  const dialog = page.locator("dialog[open]");
  const panel = dialog.locator("section.readiness");
  await expect(panel).toContainText("Not ready");
  await expect(panel.locator('[data-check="allowed_websites"]')).toContainText("To do");
  await expect(panel.locator('[data-check="privacy_notice"]')).toContainText("Open Widgets");
  await expectAccessible(page, { include: "dialog[open]" });

  // A person confirms the review; the name and date are kept, and it can be withdrawn.
  await panel.locator('[data-check="privacy_review"]').getByRole("button", { name: "Confirm…" }).click();
  const confirm = page.locator("dialog[open]").last();
  await confirm.getByLabel(/^Note/).fill("DPO opinion of 3 December");
  await confirm.getByRole("button", { name: "Confirm", exact: true }).click();
  const review = panel.locator('[data-check="privacy_review"]');
  await expect(review).toContainText("Confirmed by");
  await expect(review).toContainText("DPO opinion of 3 December");
  await review.getByRole("button", { name: "Withdraw" }).click();
  await expect(panel.locator('[data-check="privacy_review"]')).toContainText("To do");
  await dialog.getByRole("button", { name: "Close" }).first().click();

  // Saving a widget with something blocking open shows what is missing, with a link to the fix.
  await row.getByRole("button", { name: "Edit" }).click();
  await page.locator("dialog[open]").getByRole("button", { name: "Save" }).click();
  const after = page.locator("dialog[open]");
  await expect(after.locator("h2")).toContainText("Readiness of Readiness e2e");
  await after.locator('[data-check="allowed_websites"]').getByRole("link", { name: "Open Widgets" }).click();
  await expect(page.locator("dialog[open] h2")).toContainText("Edit Readiness e2e");
  await page.locator("dialog[open]").getByRole("button", { name: "Close" }).first().click();

  // Saving the assistant: the same open items are not shown again; something new missing is.
  await openPage(page, "assistants");
  const assistantRow = page.locator("main tr", { hasText: "Readiness e2e" });
  await assistantRow.getByRole("button", { name: "Edit" }).click();
  const checked = page.waitForResponse((r) => r.url().includes(`/v1/admin/readiness?assistantId=${a.id}`));
  await page.locator("dialog[open]").getByRole("button", { name: "Save" }).click();
  await checked;
  await expect(page.locator("dialog[open]")).toHaveCount(0);
  await assistantRow.getByRole("button", { name: "Edit" }).click();
  await page.locator('dialog[open] [name="disclaimer"]').fill("Replies from the front office.");
  await page.locator("dialog[open]").getByRole("button", { name: "Save" }).click();
  await expect(page.locator("dialog[open] section.readiness")).toContainText("Not ready");
  await expect(page.locator('dialog[open] [data-check="ai_disclosure"]')).toContainText("To do");
  await page.request.delete(`/v1/admin/widgets/${widgetId}`, { headers: auth });
});

test("states how a model's answers are marked, and offers to run the quality tests again after a change of model", async ({ page }) => {
  const auth = { authorization: `Bearer ${seed().adminKey}` };
  // Its own alias, so the other tests' assistants keep their models.
  const conn = await (await page.request.post("/v1/admin/model-connections", {
    headers: auth,
    data: { name: "Marking e2e", provider: "openai-compatible", baseUrl: "https://models.example.com/v1", model: "m1", aliases: ["rerun"] },
  })).json();
  const a = await (await page.request.post("/v1/admin/assistants", { headers: auth, data: { name: "Rerun e2e", modelAlias: "rerun", followUps: false, queryRewrite: false } })).json();
  const suite = await (await page.request.post("/v1/admin/evals", { headers: auth, data: { name: "Rerun questions", assistantId: a.id } })).json();
  expect((await page.request.post(`/v1/admin/evals/${suite.id}/cases`, { headers: auth, data: { cases: [{ question: "When is the office open?" }] } })).status()).toBe(201);
  await signIn(page);
  await openPage(page, "models");
  const row = page.locator("main tr", { hasText: "Marking e2e" });
  await expect(row).toContainText("AI marking: Not stated");

  // The choices come from the server's list; a change of model offers the runs, and none starts on its own.
  await row.getByRole("button", { name: "Edit" }).click();
  const form = page.locator("dialog[open]");
  const marking = form.getByLabel("How answers are marked as AI-generated");
  await expect(marking.locator("option")).toHaveText(["Not stated", "By the model's provider (upstream)", "vLLM watermark (vllm-gumbel)", "Not marked (none)"]);
  await marking.selectOption("upstream");
  await form.locator('input[name="model"]').fill("m2");
  await expectAccessible(page, { include: "dialog[open]" });
  await form.getByRole("button", { name: "Save" }).click();
  const offer = page.locator("dialog[open]", { hasText: "Run the quality tests again?" });
  await expect(offer).toContainText("Rerun questions · Rerun e2e");
  await expect(offer.getByRole("button", { name: "Run", exact: true })).toBeVisible();
  await offer.getByRole("button", { name: "Close" }).click();
  await expect(row).toContainText("AI marking: By the model's provider (upstream)");
  expect((await (await page.request.get(`/v1/admin/evals/${suite.id}/runs`, { headers: auth })).json()).items).toEqual([]);

  // A new name is no change of model: nothing is offered.
  await row.getByRole("button", { name: "Edit" }).click();
  await page.locator('dialog[open] input[name="name"]').fill("Marking e2e renamed");
  await page.locator("dialog[open]").getByRole("button", { name: "Save" }).click();
  await expect(page.locator("main tr", { hasText: "Marking e2e renamed" })).toBeVisible();
  await expect(page.locator("dialog[open]")).toHaveCount(0);

  await page.request.delete(`/v1/admin/assistants/${a.id}`, { headers: auth });
  await page.request.delete(`/v1/admin/model-connections/${conn.id}`, { headers: auth });
});

test("shows the readiness again after a save when an item is open for another reason", async ({ page }) => {
  const auth = { authorization: `Bearer ${seed().adminKey}` };
  const a = await (await page.request.post("/v1/admin/assistants", { headers: auth, data: { name: "Reason e2e", followUps: false, queryRewrite: false } })).json();
  const widgetId = (await (await page.request.post("/v1/admin/widgets", { headers: auth, data: { assistantId: a.id, name: "Reason e2e" } })).json()).widget.id;
  await signIn(page);
  await openPage(page, "widgets");
  const row = page.locator("main tr", { hasText: "Reason e2e" });
  const save = async (origins) => {
    await row.getByRole("button", { name: "Edit" }).click();
    if (origins !== undefined) await page.locator('dialog[open] [name="allowedOrigins"]').fill(origins);
    const checked = page.waitForResponse((r) => r.url().includes(`/v1/admin/widgets/${widgetId}/readiness`));
    await page.locator("dialog[open]").getByRole("button", { name: "Save" }).click();
    await checked;
  };
  // No website: shown once.
  await save();
  const shown = page.locator("dialog[open]", { hasText: "Readiness of Reason e2e" });
  await expect(shown.locator('[data-check="allowed_websites"]')).toContainText("To do");
  await shown.getByRole("button", { name: "Close" }).first().click();
  await save();
  await expect(page.locator("dialog[open]")).toHaveCount(0);
  // Any website: the same item, open for another reason, is shown again.
  await save("*");
  await expect(shown.locator('[data-check="allowed_websites"]')).toContainText("List the addresses of your sites instead of *.");
  await shown.getByRole("button", { name: "Close" }).first().click();
  await page.request.delete(`/v1/admin/assistants/${a.id}`, { headers: auth });
});

/** A widget whose only open blocking item is its assistant's notice without AI words; `done()` removes it. */
async function readyButTheNotice(page, name) {
  const auth = { authorization: `Bearer ${seed().adminKey}` };
  const get = async (path) => (await page.request.get(`/v1/admin${path}`, { headers: auth })).json();
  const settings = await get("/settings");
  if (settings.retentionDays === null) expect((await page.request.patch("/v1/admin/settings", { headers: auth, data: { retentionDays: 90 } })).status()).toBe(200);
  const a = await (await page.request.post("/v1/admin/assistants", { headers: auth, data: { name, disclaimer: "Servizio a cura del Comune.", groundedOnly: false, followUps: false, queryRewrite: false } })).json();
  const { widget } = await (await page.request.post("/v1/admin/widgets", { headers: auth, data: { assistantId: a.id, name, allowedOrigins: ["https://www.comune.example"] } })).json();
  expect((await page.request.patch(`/v1/admin/widgets/${widget.id}`, { headers: auth, data: { theme: { ...widget.theme, privacyUrl: "https://www.comune.example/privacy" } } })).status()).toBe(200);
  // What a person decides (the DPO's review, quotes only while no model answers), confirmed as shown.
  for (const i of (await get(`/widgets/${widget.id}/readiness`)).items) {
    if (i.state !== "todo" || i.severity !== "blocking" || i.id === "ai_disclosure") continue;
    expect(i.fingerprint, `${i.id}:${i.reason}`).toBeTruthy();
    expect((await page.request.post(`/v1/admin/widgets/${widget.id}/readiness/confirm`, { headers: auth, data: { check: i.id, fingerprint: i.fingerprint, revision: i.revision } })).status()).toBe(200);
  }
  const open = (await get(`/widgets/${widget.id}/readiness`)).items.filter((i) => i.state === "todo" && i.severity === "blocking").map((i) => i.id);
  expect(open).toEqual(["ai_disclosure"]);
  return {
    assistant: a,
    widget,
    done: async () => {
      await page.request.delete(`/v1/admin/assistants/${a.id}`, { headers: auth });
      if (settings.retentionDays === null) await page.request.patch("/v1/admin/settings", { headers: auth, data: { retentionDays: null } });
    },
  };
}

test("shows the readiness again after a save when an item opens again after the widget was ready", async ({ page }) => {
  const { done } = await readyButTheNotice(page, "Ready again e2e");
  try {
    await signIn(page);
    await openPage(page, "assistants");
    const row = page.locator("main tr", { hasText: "Ready again e2e" });
    const save = async (disclaimer) => {
      await row.getByRole("button", { name: "Edit" }).click();
      if (disclaimer !== undefined) await page.locator("dialog[open]").getByLabel("Disclaimer").fill(disclaimer);
      const checked = page.waitForResponse((r) => r.url().includes("/v1/admin/readiness?assistantId="));
      await page.locator("dialog[open]").getByRole("button", { name: "Save" }).click();
      await checked;
    };
    // The notice without AI words: shown after the save, confirmed there as intended; the widget is ready.
    await save();
    const shown = page.locator("dialog[open]", { hasText: "Readiness of Ready again e2e" });
    await shown.locator('[data-check="ai_disclosure"]').getByRole("button", { name: "Confirm as intended…" }).click();
    await page.locator("dialog[open]").last().getByRole("button", { name: "Confirm", exact: true }).click();
    await expect(shown.locator(".rd-summary")).toContainText("Ready: nothing blocking is open.");
    await page.screenshot({ path: test.info().outputPath("ready-in-popup.png") });
    await shown.getByRole("button", { name: "Close" }).first().click();
    // Another notice without AI words: the same item, open again after the widget was ready, is shown again.
    await save("Le risposte sono indicative.");
    await expect(shown.locator('[data-check="ai_disclosure"]')).toContainText("To do");
    await expect(shown.locator('[data-check="ai_disclosure"]')).toContainText("Le risposte sono indicative.");
    await page.screenshot({ path: test.info().outputPath("open-again-popup.png") });
    await shown.getByRole("button", { name: "Close" }).first().click();
  } finally {
    await done();
  }
});

test("a confirmation covers what the dialog showed: a text saved meanwhile is shown to read again", async ({ page }) => {
  const auth = { authorization: `Bearer ${seed().adminKey}` };
  const { assistant, widget, done } = await readyButTheNotice(page, "Changed meanwhile e2e");
  try {
    await signIn(page);
    await page.goto(`/admin/#/widgets?readiness=${widget.id}`);
    const panel = page.locator("dialog[open] section.readiness");
    await panel.locator('[data-check="ai_disclosure"]').getByRole("button", { name: "Confirm as intended…" }).click();
    const confirm = page.locator("dialog[open]").last();
    await expect(confirm).toContainText("Servizio a cura del Comune.");
    // Another admin saves another text while this dialog is open: the server refuses the confirmation (409 changed).
    allowConsoleError(page, /status of 409 .*\/readiness\/confirm/);
    expect((await page.request.patch(`/v1/admin/assistants/${assistant.id}`, { headers: auth, data: { disclaimer: "Le risposte sono indicative." } })).status()).toBe(200);
    await confirm.getByRole("button", { name: "Confirm", exact: true }).click();
    await expect(confirm).toContainText("This item changed while you were reading it. It is shown again as it is now: read it, then confirm.");
    await expect(confirm).toContainText("Le risposte sono indicative.");
    await expect(confirm).not.toContainText("Servizio a cura del Comune.");
    await page.screenshot({ path: test.info().outputPath("changed-meanwhile.png") });
    const item = async () => (await (await page.request.get(`/v1/admin/widgets/${widget.id}/readiness`, { headers: auth })).json()).items.find((i) => i.id === "ai_disclosure");
    expect((await item()).state).toBe("todo");
    // Read again, confirmed for the text now shown.
    await confirm.getByRole("button", { name: "Confirm", exact: true }).click();
    await expect(panel.locator('[data-check="ai_disclosure"]')).toContainText("Confirmed by");
    expect(await item()).toMatchObject({ state: "confirmed", params: { text: "Le risposte sono indicative." } });
  } finally {
    await done();
  }
});

test("withdraws only the confirmation shown: one given meanwhile is kept, and the list shows it", async ({ page }) => {
  const auth = { authorization: `Bearer ${seed().adminKey}` };
  const { widget, done } = await readyButTheNotice(page, "Withdraw shown e2e");
  try {
    await signIn(page);
    await page.goto(`/admin/#/widgets?readiness=${widget.id}`);
    const panel = page.locator("dialog[open] section.readiness");
    const review = panel.locator('[data-check="privacy_review"]');
    await expect(review).toContainText("Confirmed by");
    // Meanwhile another admin withdraws it and confirms it again with another note.
    const item = async () => (await (await page.request.get(`/v1/admin/widgets/${widget.id}/readiness`, { headers: auth })).json()).items.find((i) => i.id === "privacy_review");
    expect((await page.request.post(`/v1/admin/widgets/${widget.id}/readiness/withdraw`, { headers: auth, data: { check: "privacy_review", revision: (await item()).revision } })).status()).toBe(204);
    const open = await item();
    expect((await page.request.post(`/v1/admin/widgets/${widget.id}/readiness/confirm`, { headers: auth, data: { check: "privacy_review", note: "Second opinion", fingerprint: open.fingerprint, revision: open.revision } })).status()).toBe(200);
    // Withdraw on what this page shows: refused (409 changed), said, and the list shows the new confirmation.
    allowConsoleError(page, /status of 409 .*\/readiness\/withdraw/);
    await review.getByRole("button", { name: "Withdraw" }).click();
    const error = page.locator("dialog[open]", { hasText: "This cannot be done" });
    await expect(error).toContainText("This item changed while you were reading it. Close this window to see the list as it is now.");
    await error.getByRole("button", { name: "Close" }).first().click();
    await expect(review).toContainText("Second opinion");
    expect(await item()).toMatchObject({ state: "confirmed", confirmation: { note: "Second opinion" } });
  } finally {
    await done();
  }
});

test("lists in Chinese with Chinese punctuation: models and how they mark answers", async ({ page }) => {
  const auth = { authorization: `Bearer ${seed().adminKey}` };
  const conns = [];
  for (const [name, model] of [["标记一", "m-zh-1"], ["标记二", "m-zh-2"]]) {
    conns.push(await (await page.request.post("/v1/admin/model-connections", { headers: auth, data: { name, provider: "openai-compatible", baseUrl: "https://models.example.com/v1", model, aliases: ["zhmark"] } })).json());
  }
  const a = await (await page.request.post("/v1/admin/assistants", { headers: auth, data: { name: "Punteggiatura e2e", modelAlias: "zhmark", followUps: false, queryRewrite: false } })).json();
  const { widget } = await (await page.request.post("/v1/admin/widgets", { headers: auth, data: { assistantId: a.id, name: "Punteggiatura e2e" } })).json();
  try {
    await signIn(page, { lang: "zh" });
    await page.goto(`/admin/#/widgets?readiness=${widget.id}`);
    const panel = page.locator("dialog[open] section.readiness");
    const marking = panel.locator('[data-check="output_marking"]');
    await expect(marking).toContainText("标记一（未说明）和标记二（未说明）");
    for (const text of [await marking.textContent(), await panel.locator(".rd-summary").textContent()]) {
      expect(text).not.toMatch(/[。：；，][ ]|\(未|, /);
    }
    await marking.scrollIntoViewIfNeeded();
    await page.screenshot({ path: test.info().outputPath("zh-marking.png") });
  } finally {
    await page.request.delete(`/v1/admin/assistants/${a.id}`, { headers: auth });
    for (const c of conns) await page.request.delete(`/v1/admin/model-connections/${c.id}`, { headers: auth });
  }
});

test("reports a failure to reload the readiness after a withdrawal in the after-save window", async ({ page }) => {
  const { widget, done } = await readyButTheNotice(page, "Withdraw reload e2e");
  try {
    await signIn(page);
    await openPage(page, "assistants");
    const checked = page.waitForResponse((r) => r.url().includes("/v1/admin/readiness?assistantId="));
    await page.locator("main tr", { hasText: "Withdraw reload e2e" }).getByRole("button", { name: "Edit" }).click();
    await page.locator("dialog[open]").getByRole("button", { name: "Save" }).click();
    await checked;
    const shown = page.locator("dialog[open]", { hasText: "Readiness of Withdraw reload e2e" });
    // The withdrawal is saved, then the list cannot be read again: said, not left showing the item as confirmed.
    allowConsoleError(page, /status of 500/);
    await page.route(`**/v1/admin/widgets/${widget.id}/readiness?*`, (route) => route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: { code: "internal", message: "readiness unavailable" } }) }), { times: 1 });
    await shown.locator('[data-check="privacy_review"]').getByRole("button", { name: "Withdraw" }).click();
    await expect(page.locator("dialog[open]", { hasText: "Something went wrong" })).toBeVisible();
  } finally {
    await done();
  }
});

test("wraps a long address in the readiness list instead of cutting it off", async ({ page }) => {
  const auth = { authorization: `Bearer ${seed().adminKey}` };
  const a = await (await page.request.post("/v1/admin/assistants", { headers: auth, data: { name: "Long address e2e", followUps: false, queryRewrite: false } })).json();
  const { widget } = await (await page.request.post("/v1/admin/widgets", { headers: auth, data: { assistantId: a.id, name: "Long address e2e" } })).json();
  // One long word, with no place to break a line (a document id).
  const url = `https://www.comune.example/${"informativaprivacytrattamentodati".repeat(8)}`;
  expect((await page.request.patch(`/v1/admin/widgets/${widget.id}`, { headers: auth, data: { theme: { ...widget.theme, privacyUrl: url } } })).status()).toBe(200);
  try {
    await signIn(page);
    await page.goto(`/admin/#/widgets?readiness=${widget.id}`);
    const list = page.locator("dialog[open] section.readiness .rd-list");
    await expect(list).toContainText(url);
    expect(await list.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await list.locator('[data-check="privacy_notice"]').scrollIntoViewIfNeeded();
    await page.screenshot({ path: test.info().outputPath("long-address.png") });
  } finally {
    await page.request.delete(`/v1/admin/assistants/${a.id}`, { headers: auth });
  }
});

test("Run all starts the other quality tests when one is already running or fails to start", async ({ page }) => {
  const auth = { authorization: `Bearer ${seed().adminKey}` };
  const a = await (await page.request.post("/v1/admin/assistants", { headers: auth, data: { name: "Run all e2e", followUps: false, queryRewrite: false } })).json();
  const suites = [];
  for (const name of ["Run all first", "Run all second", "Run all third"]) {
    const suite = await (await page.request.post("/v1/admin/evals", { headers: auth, data: { name, assistantId: a.id } })).json();
    expect((await page.request.post(`/v1/admin/evals/${suite.id}/cases`, { headers: auth, data: { cases: [{ question: "When is the office open?" }] } })).status()).toBe(201);
    suites.push(suite);
  }
  try {
    await signIn(page);
    await openPage(page, "assistants");
    await page.locator("main tr", { hasText: "Run all e2e" }).getByRole("button", { name: "Edit" }).click();
    await page.locator("dialog[open]").getByLabel("Model alias").selectOption("fast");
    await page.locator("dialog[open]").getByRole("button", { name: "Save" }).click();
    const offer = page.locator("dialog[open]", { hasText: "Run the quality tests again?" });
    await expect(offer).toContainText("Run all first · Run all e2e");
    // The first one was started elsewhere meanwhile (409 already_running); the second cannot start now.
    allowConsoleError(page, /status of (409|500) .*\/runs/);
    const answer = (status, error) => (route) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify({ error }) });
    await page.route(`**/v1/admin/evals/${suites[0].id}/runs`, answer(409, { code: "conflict", message: "a run of this suite is already in progress", details: { reason: "already_running" } }));
    await page.route(`**/v1/admin/evals/${suites[1].id}/runs`, answer(500, { code: "internal", message: "the run could not be queued" }));
    await offer.getByRole("button", { name: "Run all" }).click();
    await expect(offer.locator("li", { hasText: "Run all first" }).getByRole("link", { name: "Already running: open" })).toBeVisible();
    // The failure is said on its own line, which can be run again; the next one still starts.
    const second = offer.locator("li", { hasText: "Run all second" });
    await expect(second).toContainText("the run could not be queued");
    await expect(second.getByRole("button", { name: "Run" })).toBeVisible();
    await expect(offer.locator("li", { hasText: "Run all third" }).getByRole("link", { name: "Started: open" })).toBeVisible();
    await expect(offer.getByRole("button", { name: "Run all" })).toBeEnabled();
    await page.screenshot({ path: test.info().outputPath("run-all.png") });
    expect((await (await page.request.get(`/v1/admin/evals/${suites[2].id}/runs`, { headers: auth })).json()).items).toHaveLength(1);
    // Run again on its own once it can start: the failure said before goes.
    await page.unroute(`**/v1/admin/evals/${suites[1].id}/runs`);
    await second.getByRole("button", { name: "Run" }).click();
    await expect(second.getByRole("link", { name: "Started: open" })).toBeVisible();
    await expect(second).not.toContainText("the run could not be queued");
  } finally {
    await page.request.delete(`/v1/admin/assistants/${a.id}`, { headers: auth });
  }
});

/** An assistant with a widget that has a blocking item open (no website allowed) and a quality test of one question. */
async function assistantWithOffer(page, name) {
  const auth = { authorization: `Bearer ${seed().adminKey}` };
  const a = await (await page.request.post("/v1/admin/assistants", { headers: auth, data: { name, followUps: false, queryRewrite: false } })).json();
  expect((await page.request.post("/v1/admin/widgets", { headers: auth, data: { assistantId: a.id, name } })).status()).toBe(201);
  const suite = await (await page.request.post("/v1/admin/evals", { headers: auth, data: { name: `${name} questions`, assistantId: a.id } })).json();
  expect((await page.request.post(`/v1/admin/evals/${suite.id}/cases`, { headers: auth, data: { cases: [{ question: "When is the office open?" }] } })).status()).toBe(201);
  return { a, remove: () => page.request.delete(`/v1/admin/assistants/${a.id}`, { headers: auth }) };
}

/** Edits the assistant on the Assistants page to answer with another alias, and saves. */
async function changeAlias(page, name, alias) {
  await page.locator("main tr", { hasText: name }).getByRole("button", { name: "Edit" }).click();
  await page.locator("dialog[open]").getByLabel("Model alias").selectOption(alias);
  await page.locator("dialog[open]").getByRole("button", { name: "Save" }).click();
}

test("opens the readiness after the quality-test offer only on the page of the save, not after a link in the offer", async ({ page }) => {
  const name = "Offer link e2e";
  const { remove } = await assistantWithOffer(page, name);
  try {
    await signIn(page);
    await openPage(page, "assistants");
    await changeAlias(page, name, "fast");
    const offer = page.locator("dialog[open]", { hasText: "Run the quality tests again?" });
    await offer.getByRole("button", { name: "Run", exact: true }).click();
    // Following the run's link leaves the page: the readiness, read meanwhile, is not shown over the run.
    const checked = page.waitForResponse((r) => r.url().includes("/v1/admin/readiness?assistantId="));
    await offer.getByRole("link", { name: "Started: open" }).click();
    await expect(page).toHaveURL(/#\/evals\//);
    await checked;
    await page.evaluate(() => new Promise((done) => setTimeout(done, 300)));
    await expect(page.locator("dialog[open]")).toHaveCount(0);

    // Closing the offer on the page still shows it, also after it was left out above.
    await openPage(page, "assistants");
    await changeAlias(page, name, "standard");
    await page.locator("dialog[open]", { hasText: "Run the quality tests again?" }).getByRole("button", { name: "Close" }).click();
    await expect(page.getByRole("dialog", { name: `Readiness of ${name}` })).toBeVisible();
  } finally {
    await remove();
  }
});

test("shows an item again once its widget was found ready, also when that was read after the person left the page", async ({ page }) => {
  const name = "Ready elsewhere e2e";
  const { done } = await readyButTheNotice(page, name);
  try {
    await signIn(page);
    await openPage(page, "assistants");
    const save = async (disclaimer) => {
      await page.locator("main tr", { hasText: name }).getByRole("button", { name: "Edit" }).click();
      if (disclaimer !== undefined) await page.locator("dialog[open]").getByLabel("Disclaimer").fill(disclaimer);
      const checked = page.waitForResponse((r) => r.url().includes("/v1/admin/readiness?assistantId="));
      await page.locator("dialog[open]").getByRole("button", { name: "Save" }).click();
      // In an object: awaiting the save does not wait for the readiness it reads.
      return { checked };
    };
    const shown = page.getByRole("dialog", { name: `Readiness of ${name}` });
    // The notice without AI words: shown once after a save.
    await (await save()).checked;
    await shown.getByRole("button", { name: "Close" }).first().click();
    // An AI notice makes the widget ready; its readiness comes back only once the person is on another page.
    let release;
    const held = new Promise((go) => (release = go));
    await page.route("**/v1/admin/readiness?assistantId=*", async (route) => {
      await held;
      await route.continue();
    }, { times: 1 });
    const late = await save("Risposte generate dall'intelligenza artificiale.");
    await openPage(page, "overview");
    release();
    await late.checked;
    // The same notice as before opens the same item again: shown, as after any time the widget was ready.
    await openPage(page, "assistants");
    await (await save("Servizio a cura del Comune.")).checked;
    await expect(shown.locator('[data-check="ai_disclosure"]')).toContainText("To do");
    await shown.getByRole("button", { name: "Close" }).first().click();
  } finally {
    await done();
  }
});

test("still shows the readiness after a save when the quality-test offer cannot load, after saying why", async ({ page }) => {
  const name = "Offer failure e2e";
  const { remove } = await assistantWithOffer(page, name);
  try {
    await signIn(page);
    await openPage(page, "assistants");
    allowConsoleError(page, /status of 500 .*\/v1\/admin\/evals$/);
    await page.route("**/v1/admin/evals", (route) => route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: { code: "internal", message: "the quality tests could not be read" } }) }), { times: 1 });
    await changeAlias(page, name, "fast");
    const error = page.getByRole("dialog", { name: "Something went wrong" });
    await expect(error).toContainText("the quality tests could not be read");
    await error.getByRole("button", { name: "Close" }).first().click();
    await expect(page.getByRole("dialog", { name: `Readiness of ${name}` })).toBeVisible();
  } finally {
    await remove();
  }
});

test("offers the quality tests again when another model answers first: turned off, reordered, back to the usual order, disconnected", async ({ page }) => {
  const auth = { authorization: `Bearer ${seed().adminKey}` };
  // An alias of its own, so the other tests' assistants keep their models.
  const connect = async (name, model) =>
    (await page.request.post("/v1/admin/model-connections", { headers: auth, data: { name, provider: "openai-compatible", baseUrl: "https://models.example.com/v1", model, aliases: ["offer"] } })).json();
  const first = await connect("Offer first", "offer-first");
  const second = await connect("Offer second", "offer-second");
  const a = await (await page.request.post("/v1/admin/assistants", { headers: auth, data: { name: "Offer e2e", modelAlias: "offer", followUps: false, queryRewrite: false } })).json();
  const suite = await (await page.request.post("/v1/admin/evals", { headers: auth, data: { name: "Offer questions", assistantId: a.id } })).json();
  expect((await page.request.post(`/v1/admin/evals/${suite.id}/cases`, { headers: auth, data: { cases: [{ question: "When is the office open?" }] } })).status()).toBe(201);
  await signIn(page);
  await openPage(page, "models");
  const offer = page.locator("dialog[open]", { hasText: "Run the quality tests again?" });
  const offered = async () => {
    await expect(offer).toContainText("Offer questions · Offer e2e");
    await offer.getByRole("button", { name: "Close" }).click();
    await expect(offer).toHaveCount(0);
  };
  const edit = async (name, change) => {
    await page.locator("main tr", { hasText: name }).getByRole("button", { name: "Edit" }).click();
    await change(page.locator("dialog[open]"));
    await page.locator("dialog[open]").getByRole("button", { name: "Save" }).click();
  };
  const useIt = (on) => (form) => form.getByLabel("Use this model (when off, the next model in the list answers)").setChecked(on);

  // The first one turned off, then on again.
  await edit("Offer first", useIt(false));
  await offered();
  await edit("Offer first", useIt(true));
  await offered();
  // A failover after the first: nothing to offer.
  await edit("Offer second", (form) => form.locator('input[name="model"]').fill("offer-second-2"));
  await expect(page.locator("main tr", { hasText: "Offer second" })).toContainText("offer-second-2");
  await expect(page.locator("dialog[open]")).toHaveCount(0);
  // Moved up in the alias's order, then back to the usual order.
  await page.getByRole("button", { name: "Move offer-second-2 up" }).click();
  await offered();
  await page.getByRole("button", { name: "Back to the usual order" }).click();
  await offered();
  // Disconnected.
  await page.locator("main tr", { hasText: "Offer first" }).getByRole("button", { name: "Disconnect" }).click();
  await page.locator("dialog[open]").getByRole("button", { name: "Disconnect" }).click();
  await offered();
  // Nothing ran on its own.
  expect((await (await page.request.get(`/v1/admin/evals/${suite.id}/runs`, { headers: auth })).json()).items).toEqual([]);
  await page.request.delete(`/v1/admin/assistants/${a.id}`, { headers: auth });
  for (const c of [first, second]) await page.request.delete(`/v1/admin/model-connections/${c.id}`, { headers: auth });
});
