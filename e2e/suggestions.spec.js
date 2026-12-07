import { expect, openPage, seed, signIn, test, withTestDatabase } from "./helpers.js";

test("adds a feed of suggested questions, shows it on an assistant, and hides one of its items", async ({ page, request }) => {
  const headers = { authorization: `Bearer ${seed().adminKey}` };
  const stamp = Date.now();
  const name = `Most searched ${stamp}`;
  const made = await request.post("/v1/admin/assistants", { headers, data: { name: `Feed test ${stamp}`, greeting: "Hello", mainLanguage: "en" } });
  expect(made.status(), await made.text()).toBe(201);
  const assistant = await made.json();
  let feedId = null;
  try {
    await signIn(page);
    await openPage(page, "knowledge");
    await page.getByRole("button", { name: "Add knowledge" }).click();
    const add = page.locator("dialog[open]");
    await add.getByLabel("Name").fill(name);
    await add.getByLabel("Type").selectOption("suggestions");
    // The defaults read a content_feed feed; a feed's items are public suggestions, with no access tags.
    await expect(add.getByLabel("Text field")).toHaveValue("title");
    await expect(add.getByLabel("Rank field")).toHaveValue("data.rank");
    await expect(add.getByLabel("Access tags")).toBeHidden();
    // Never weekly: its items would stop showing before the next read.
    await expect(add.getByLabel("Keep in sync")).toHaveValue("24");
    await expect(add.getByLabel("Keep in sync").locator("option")).toHaveText(["Only when I click Sync", "Every 6 hours", "Daily"]);
    await add.getByRole("textbox", { name: "URL", exact: true }).fill("https://feed.example.invalid/ricerche_popolari");
    await add.getByRole("button", { name: "Add", exact: true }).click();
    await expect(page.locator("dialog[open]")).toHaveCount(0);
    const row = page.locator("tr", { hasText: name });
    await expect(row).toContainText("suggested questions");
    await expect(row.getByRole("button", { name: "Documents" })).toHaveCount(0);

    // An item as a read would store it (the address above is never reached).
    const sources = await (await request.get("/v1/admin/sources", { headers })).json();
    feedId = sources.find((s) => s.name === name).id;
    await withTestDatabase(
      (sql) => sql`
        INSERT INTO suggestion_items (id, tenant_id, origin, source_id, external_id, language, text, rank)
        SELECT ${`sgi_e2e${stamp}`}, tenant_id, 'feed', id, 'node/1', 'en', 'How do I renew my identity card?', 1 FROM knowledge_sources WHERE id = ${feedId}`,
    );

    await openPage(page, "assistants");
    await page.locator("tr", { hasText: assistant.name }).getByRole("button", { name: "Edit" }).click();
    const form = page.locator("dialog[open]");
    // Not a knowledge source: it is chosen under "Also show".
    await expect(form.getByRole("checkbox", { name })).toHaveCount(0);
    await form.getByLabel("Feed of suggested questions").selectOption({ label: name });
    await form.getByRole("button", { name: "Save" }).click();
    await expect(page.locator("dialog[open]")).toHaveCount(0);
    const saved = await (await request.get(`/v1/admin/assistants/${assistant.id}`, { headers })).json();
    expect(saved.suggestionSources).toEqual({ feedSourceId: feedId, verifiedAnswers: false });

    await page.locator("tr", { hasText: assistant.name }).getByRole("button", { name: "Edit" }).click();
    await expect(form.getByLabel("Feed of suggested questions")).toHaveValue(feedId);
    await form.getByText("What visitors see now").click();
    const item = form.getByRole("row", { name: /How do I renew my identity card/ });
    await expect(item).toContainText("Feed");
    await item.getByRole("button", { name: "Hide" }).click();
    await expect(item).toContainText("Hidden by the team");
    await item.getByRole("button", { name: "Show again" }).click();
    await expect(item.getByRole("button", { name: "Hide" })).toBeVisible();
    await expect(item).not.toContainText("Hidden by the team");
    await form.getByRole("button", { name: "Close" }).first().click();

    // The readiness check of a widget of the assistant: advice once the feed's reads have failed for a day.
    const widgetName = `Feed widget ${stamp}`;
    const made = await request.post("/v1/admin/widgets", { headers, data: { assistantId: assistant.id, name: widgetName, allowedOrigins: ["https://www.example.com"] } });
    expect(made.status(), await made.text()).toBe(201);
    const widgetId = (await made.json()).widget.id;
    await withTestDatabase((sql) => sql`UPDATE knowledge_sources SET status = 'failed', last_error = 'HTTP 500', last_ingested_at = now() - interval '2 days', failing_since = now() - interval '26 hours' WHERE id = ${feedId}`);
    const feedItem = async () => (await (await request.get(`/v1/admin/widgets/${widgetId}/readiness`, { headers })).json()).items.find((i) => i.id === "suggestions_feed");
    await expect.poll(async () => (await feedItem())?.reason).toBe("failing");
    await openPage(page, "widgets");
    await page.locator("main tr", { hasText: widgetName }).getByRole("button", { name: "Embed" }).click();
    const check = page.locator("dialog[open] section.readiness").locator('[data-check="suggestions_feed"]');
    await expect(check).toContainText("Advice");
    await expect(check).toContainText(`The feed "${name}" has not been read since`);
    await expect(check.getByRole("link", { name: "Open Knowledge" })).toBeVisible();
    // Read again, but not for six and a half days: its items stop showing within a day.
    await withTestDatabase((sql) => sql`UPDATE knowledge_sources SET status = 'succeeded', last_error = NULL, last_ingested_at = now() - interval '6 days 12 hours', failing_since = NULL WHERE id = ${feedId}`);
    await expect.poll(async () => (await feedItem())?.reason).toBe("expiring");
    await page.locator("dialog[open]").getByRole("button", { name: "Close" }).first().click();
    await page.locator("main tr", { hasText: widgetName }).getByRole("button", { name: "Embed" }).click();
    await expect(check).toContainText(`The items of the feed "${name}" stop showing on`);
  } finally {
    await request.delete(`/v1/admin/assistants/${assistant.id}`, { headers });
    if (feedId) await request.delete(`/v1/admin/sources/${feedId}`, { headers });
  }
});

test("the assistant form keeps a feed someone else chose after the page loaded, listed or not", async ({ page, request }) => {
  const headers = { authorization: `Bearer ${seed().adminKey}` };
  const stamp = Date.now();
  const name = `Feed kept ${stamp}`;
  const made = await request.post("/v1/admin/assistants", { headers, data: { name, greeting: "Hello", mainLanguage: "en" } });
  expect(made.status(), await made.text()).toBe(201);
  const assistant = await made.json();
  let feedId = null;
  try {
    await signIn(page);
    await openPage(page, "assistants");
    // Made and chosen by another administrator once this page has its list.
    const feed = await request.post("/v1/admin/sources", { headers, data: { name: `Feed chosen meanwhile ${stamp}`, type: "suggestions", url: "https://feed.example.invalid/kept" } });
    expect(feed.status(), await feed.text()).toBe(201);
    feedId = (await feed.json()).id;
    const chosen = { feedSourceId: feedId, verifiedAnswers: true };
    expect((await request.patch(`/v1/admin/assistants/${assistant.id}`, { headers, data: { suggestionSources: chosen } })).status()).toBe(200);
    const form = page.getByRole("dialog", { name: `Edit ${name}` });
    /** Opens the form, changes only the greeting and saves: the feed and the verified answers stay chosen. */
    const saveGreeting = async (greeting, listed) => {
      await page.locator("tr", { hasText: name }).getByRole("button", { name: "Edit" }).click();
      await expect(form.getByLabel("Feed of suggested questions")).toHaveValue(listed ? feedId : "");
      await expect(form.getByRole("checkbox", { name: /The verified answers visitors use most/ })).toBeChecked();
      await form.locator('[name="greeting"]').fill(greeting);
      await form.getByRole("button", { name: "Save" }).click();
      await expect(form).toBeHidden();
      const saved = await (await request.get(`/v1/admin/assistants/${assistant.id}`, { headers })).json();
      expect([saved.greeting, saved.suggestionSources]).toEqual([greeting, chosen]);
    };
    // Listed now: chosen in the form.
    await saveGreeting("Hello from this form", true);
    // Not in the form's list (chosen just after it was read): kept all the same.
    await page.route("**/v1/admin/sources", async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, json: (await response.json()).filter((x) => x.id !== feedId) });
    });
    await saveGreeting("Hello again", false);
  } finally {
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await request.delete(`/v1/admin/assistants/${assistant.id}`, { headers });
    if (feedId) await request.delete(`/v1/admin/sources/${feedId}`, { headers });
  }
});

/** A visitor asks `question` on the demo widget; returns once it is answered. */
async function askAsVisitor(page, baseURL, question) {
  const visitor = { origin: baseURL };
  const post = async (path, data, token) => (await page.request.post(path, { headers: { ...visitor, ...(token ? { authorization: `Bearer ${token}` } : {}) }, data })).json();
  const session = (await post("/v1/sessions", { widgetId: seed().widgetId, anonymousId: `e2e-words-${Date.now()}-abcdefghij` })).token;
  const conv = (await post("/v1/conversations", {}, session)).id;
  const run = (await post(`/v1/conversations/${conv}/runs`, { content: question }, session)).run.id;
  await expect.poll(async () => (await (await page.request.get(`/v1/runs/${run}`, { headers: { ...visitor, authorization: `Bearer ${session}` } })).json()).status).toBe("completed");
}

/** Every verified answer of the tenant. */
async function savedAnswers(page) {
  const headers = { authorization: `Bearer ${seed().adminKey}` };
  const sources = await (await page.request.get("/v1/admin/sources", { headers })).json();
  const answers = [];
  for (const s of sources.filter((x) => x.type === "answers")) answers.push(...(await (await page.request.get(`/v1/admin/sources/${s.id}/answers`, { headers })).json()));
  return answers;
}

const VISITOR_WORDS = "A visitor's words: rewrite them as the team would ask.";

test("keeps a visitor's question saved unchanged from Insights marked as a visitor's words, capitals and all", async ({ page, baseURL }) => {
  // The mark keeps a visitor's wording out of the suggested questions until the team rewrites it. Words no
  // other spec's knowledge holds, so it is a knowledge gap whatever ran before.
  const question = "Quando Vola la Mongolfiera di Borgo Fiorito?";
  await askAsVisitor(page, baseURL, question);
  await signIn(page);
  await openPage(page, "insights");
  await page.locator("tr", { hasText: "Borgo Fiorito" }).first().getByRole("button", { name: "Write the answer" }).click();
  const dialog = page.locator("dialog[open]");
  await expect(dialog.getByText(VISITOR_WORDS)).toBeVisible();
  await dialog.locator('textarea[name="answer"]').fill("La mongolfiera vola la domenica mattina, col bel tempo.");
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(dialog).toHaveCount(0);
  expect((await savedAnswers(page)).find((a) => a.question === question)).toMatchObject({ questionFromVisitor: true });
});

test("saves a visitor's question whose first line the team rewrote as the team's words", async ({ page, baseURL }) => {
  await askAsVisitor(page, baseURL, "a che ora chiude il mercatino di valle serena??");
  await signIn(page);
  await openPage(page, "insights");
  await page.locator("tr", { hasText: "valle serena" }).first().getByRole("button", { name: "Write the answer" }).click();
  const dialog = page.locator("dialog[open]");
  const mark = dialog.getByText(VISITOR_WORDS);
  await expect(mark).toBeVisible();
  const rewritten = "Orari del mercatino di Valle Serena";
  await dialog.locator('textarea[name="question"]').fill(rewritten);
  await expect(mark).toBeHidden();
  await dialog.locator('textarea[name="answer"]').fill("Il mercatino chiude alle 19.");
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(dialog).toHaveCount(0);
  expect((await savedAnswers(page)).find((a) => a.question === rewritten)).toMatchObject({ questionFromVisitor: false });
});
