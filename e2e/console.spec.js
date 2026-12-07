import { allowConsoleError, expect, expectAccessible, menuViews, openPage, seed, signIn, storeUnreadableSecret, test, title } from "./helpers.js";

test("refuses a wrong admin key and stays on the sign-in page", async ({ page }) => {
  await page.goto("/admin/");
  await page.locator('input[type="password"]').fill("ea_admin_wrong");
  // The refused key is a 401 from the API; the browser logs that failed request on its own.
  allowConsoleError(page, /status of 401 .*\/v1\/admin\/me$/);
  await page.locator('form button[type="submit"]').last().click();
  await expect(page.locator(".login .notice")).toBeVisible();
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
      headers: { authorization: `Bearer ${sessionStorage.getItem("embed-assistant-admin-key")}`, "content-type": "application/json" },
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
        headers: { authorization: `Bearer ${sessionStorage.getItem("embed-assistant-admin-key")}`, ...(b ? { "content-type": "application/json" } : {}) },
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
    // The seed's assistant names no language for its main texts: one tab, "Main texts".
    await expect(tabs).toHaveText(["Main texts"]);
    await expect(tabs.first()).toHaveAttribute("aria-selected", "true");
    // A version needs the main texts' language first: the console asks for it.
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
    // The tab counts the main texts it lacks: name, greeting, suggestions, disclaimer.
    const count = italian.locator(".badge");
    await expect(count).toHaveText("4");
    await greeting.fill(it.greeting);
    await expect(count).toHaveText("3");
    await expect(italian).toHaveAccessibleName(/^Italiano\W+3 main texts not yet in this language$/);
    // The handoff message is edited here too, and the notes above Save list what to check.
    await panel.locator('[name="handoff.messages.it"]').fill(it.message);
    await expect(dialog.locator(".notice.lines")).toContainText("Italiano: 3 texts are only in the main language.");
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
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(page.locator("dialog[open]")).toHaveCount(0);
    const saved = (await adminApi(page, "GET", "/assistants")).find((a) => a.id === first.id);
    expect(saved.mainLanguage).toBe("en");
    expect(saved.texts).toEqual({ it: { greeting: it.greeting } });
    expect(saved.handoff.messages).toEqual({ it: it.message });

    // The version history shows them by language.
    await page.getByRole("button", { name: "History" }).first().click();
    await page.getByRole("dialog", { name: /^History of / }).getByRole("button", { name: "Compare" }).first().click();
    const compare = page.getByRole("dialog", { name: /compared with live/ });
    await expect(compare.getByRole("row", { name: /Language of the main texts/ })).toContainText("English");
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
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(page.locator("dialog[open]")).toHaveCount(0);
    const after = (await adminApi(page, "GET", "/assistants")).find((a) => a.id === first.id);
    expect([after.texts, after.handoff.messages, after.mainLanguage]).toEqual([{}, {}, null]);
  } finally {
    // The other tests (and the widget's) expect the seed's assistant as it was.
    await adminApi(page, "PATCH", `/assistants/${first.id}`, { texts: {}, mainLanguage: null, handoff: { ...first.handoff, messages: {} } });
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
    await panel.locator(`[name="texts.${other.code}.subtitle"]`).fill("Subtitle in another language");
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
    await edit.getByRole("button", { name: "Save" }).click();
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
  // No floor above 0.5: higher ones refuse nearly every question the sources answer.
  expect(await floor.locator("option").evaluateAll((os) => os.map((o) => [o.value, o.textContent]))).toEqual([
    ["", "Server setting (normally Lenient)"],
    ["0", "Off: quote the closest passages, even unrelated ones"],
    ["0.25", "Lenient"],
    ["0.5", "Strict"],
  ]);
  await floor.selectOption({ label: "Strict" });
  await page.locator("dialog[open]").getByRole("button", { name: "Save" }).click();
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
      const headers = { authorization: `Bearer ${sessionStorage.getItem("embed-assistant-admin-key")}`, "content-type": "application/json" };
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
  await expect(page.locator('form button[type="submit"]').last()).toHaveText("Accedi con la chiave");
  // A choice made on the sign-in page wins from then on.
  await page.locator(".login-lang select").selectOption("en");
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await expect(page.locator('form button[type="submit"]').last()).toHaveText("Sign in with key");
  await context.close();
});

test("signs out", async ({ page }) => {
  await signIn(page);
  await page.locator("summary.who").click();
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.locator('input[type="password"]')).toBeVisible();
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
