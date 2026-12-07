import { adminKeyForm, allowConsoleError, expect, expectAccessible, menuViews, openPage, seed, signIn, storeUnreadableSecret, test, title } from "./helpers.js";

test("refuses a wrong admin key and stays on the sign-in page", async ({ page }) => {
  await page.goto("/admin/");
  const form = await adminKeyForm(page);
  await form.locator("input").fill("ea_admin_wrong");
  // The refused key is a 401 from the API; the browser logs that failed request on its own.
  allowConsoleError(page, /status of 401 .*\/v1\/admin\/me$/);
  await form.locator('button[type="submit"]').click();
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

test("writes the handoff message in other languages, each language once, and keeps them", async ({ page }) => {
  const zh = "我们已把你的请求转给工作人员，会尽快回复你。";
  const en = "We passed your request to our staff: we will reply soon.";
  /** The handoff messages per language of the first assistant, as saved. */
  const saved = () =>
    page.evaluate(async () => {
      const r = await fetch("/v1/admin/assistants", { headers: { authorization: `Bearer ${sessionStorage.getItem("embed-assistant-admin-key")}` } });
      return (await r.json())[0].handoff.messages;
    });
  const edit = async () => {
    await page.getByRole("button", { name: "Edit" }).first().click();
    return page.locator("dialog[open]").getByRole("group", { name: "Message in other languages" });
  };
  // After the save, the readiness check of the assistant's widgets: shown once when something blocking is open.
  const save = async ({ readiness = false } = {}) => {
    const checked = page.waitForResponse((r) => r.url().includes("/v1/admin/readiness?assistantId="));
    await page.locator("dialog[open]").getByRole("button", { name: "Save" }).click();
    await checked;
    if (readiness) await page.getByRole("dialog", { name: /^Readiness of / }).getByRole("button", { name: "Close" }).first().click();
    await expect(page.locator("dialog[open]")).toHaveCount(0);
  };
  await signIn(page);
  await openPage(page, "assistants");
  expect(await saved()).toEqual({});
  let group = await edit();
  // None yet: only the button and the hint, which describes the group.
  await expect(group.getByRole("combobox")).toHaveCount(0);
  await expect(group).toHaveAccessibleDescription(/reads the text written for it instead of the message above/);
  const add = group.getByRole("button", { name: "Add a language" });
  await add.click();
  const first = group.getByRole("combobox", { name: "Language" });
  await expect(first).toBeFocused();
  await expect(first).toHaveValue("");
  await first.selectOption("zh");
  // A language without its text: marked, and nothing is saved.
  await page.locator("dialog[open]").getByRole("button", { name: "Save" }).click();
  const zhText = group.getByRole("textbox", { name: "Message in 中文" });
  await expect(zhText).toBeFocused();
  await expect(zhText).toHaveAttribute("aria-invalid", "true");
  await expect(zhText).toHaveAccessibleDescription("Write the message in 中文, or remove the language.");
  // Another language: the mistake was about the one before.
  await first.selectOption("ja");
  await expect(group.getByRole("textbox", { name: "Message in 日本語" })).not.toHaveAttribute("aria-invalid", "true");
  await expect(group.locator("[data-field-error]")).toHaveCount(0);
  await first.selectOption("zh");
  await zhText.fill(zh);
  await add.click();
  const second = group.getByRole("combobox", { name: "Language" }).last();
  // A text without its language: the language is marked.
  await group.getByRole("textbox", { name: "Message", exact: true }).fill(en);
  await page.locator("dialog[open]").getByRole("button", { name: "Save" }).click();
  await expect(second).toBeFocused();
  await expect(second).toHaveAccessibleDescription("Choose the language of this message.");
  // A language another row has cannot be chosen again.
  await expect(second.locator('option[value="zh"]')).toBeDisabled();
  await second.selectOption("en");
  await expect(second).not.toHaveAttribute("aria-invalid", "true");
  await expect(group.getByRole("textbox", { name: "Message in English" })).toHaveValue(en);
  await expectAccessible(page, { include: "dialog[open]" });
  // Add stops when the rows can take every language left; rows left empty are not saved.
  for (let i = 0; i < 6; i++) await add.click();
  await expect(group.getByRole("combobox", { name: "Language" })).toHaveCount(8);
  await expect(add).toBeDisabled();
  // The demo widget is not ready yet: its readiness check shows once after the first save.
  await save({ readiness: true });
  expect(await saved()).toEqual({ zh, en });
  // The version history shows them, by language.
  await page.getByRole("button", { name: "History" }).first().click();
  await page.getByRole("dialog", { name: /^History of / }).getByRole("button", { name: "Compare" }).first().click();
  const change = page.getByRole("dialog", { name: /compared with live/ }).getByRole("row", { name: /Message in other languages/ });
  await expect(change).toContainText(`English: ${en}`);
  await expect(change).toContainText(`中文: ${zh}`);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await expect(page.locator("dialog[open]")).toHaveCount(0);

  // Opened again: in the order of the widget's languages. Removed with the keyboard, the focus stays in the list.
  group = await edit();
  await expect(group.getByRole("combobox", { name: "Language" })).toHaveCount(2);
  await expect(group.getByRole("combobox", { name: "Language" }).first()).toHaveValue("en");
  await expect(group.getByRole("textbox", { name: "Message in 中文" })).toHaveValue(zh);
  await group.getByRole("button", { name: "Remove English" }).focus();
  await page.keyboard.press("Enter");
  await expect(group.getByRole("combobox", { name: "Language" })).toHaveCount(1);
  await expect(group.getByRole("combobox", { name: "Language" })).toBeFocused();
  await save();
  expect(await saved()).toEqual({ zh });
  group = await edit();
  await group.getByRole("button", { name: "Remove 中文" }).click();
  await expect(group.getByRole("button", { name: "Add a language" })).toBeFocused();
  await save();
  expect(await saved()).toEqual({});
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

test("signs out", async ({ page }) => {
  await signIn(page);
  await page.locator("summary.who").click();
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.locator('.login input[autocomplete="current-password"]')).toBeVisible();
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
    const error = page.locator("dialog[open]", { hasText: "Something went wrong" });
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
