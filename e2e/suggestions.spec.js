import { allowConsoleError, expect, openPage, seed, signIn, test, withTestDatabase } from "./helpers.js";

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
    // Read again each time it opens (here an item stored meanwhile), once while a read is under way.
    const panel = form.getByText("What visitors see now");
    await panel.click();
    await withTestDatabase(
      (sql) => sql`
        INSERT INTO suggestion_items (id, tenant_id, origin, source_id, external_id, language, text, rank)
        SELECT ${`sgi_e2f${stamp}`}, tenant_id, 'feed', id, 'node/2', 'en', 'Where do I pay the waste tax?', 2 FROM knowledge_sources WHERE id = ${feedId}`,
    );
    let reads = 0;
    let release;
    const held = new Promise((r) => (release = r));
    await page.route(`**/v1/admin/assistants/${assistant.id}/suggestions`, async (route) => {
      reads++;
      await held;
      await route.continue();
    });
    await panel.click();
    await expect(form.getByText("Loading…")).toBeVisible();
    await panel.click();
    await panel.click();
    release();
    await expect(form.getByRole("row", { name: /Where do I pay the waste tax/ })).toBeVisible();
    await page.unroute(`**/v1/admin/assistants/${assistant.id}/suggestions`);
    expect(reads).toBe(1);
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

test("the assistant form keeps a feed someone else chose after the page loaded, listed or not, and None clears it", async ({ page, request }) => {
  const headers = { authorization: `Bearer ${seed().adminKey}` };
  const stamp = Date.now();
  const name = `Feed kept ${stamp}`;
  const feedName = `Feed chosen meanwhile ${stamp}`;
  const made = await request.post("/v1/admin/assistants", { headers, data: { name, greeting: "Hello", mainLanguage: "en" } });
  expect(made.status(), await made.text()).toBe(201);
  const assistant = await made.json();
  let feedId = null;
  try {
    await signIn(page);
    await openPage(page, "assistants");
    // Made and chosen by another administrator once this page has its list.
    const feed = await request.post("/v1/admin/sources", { headers, data: { name: feedName, type: "suggestions", url: "https://feed.example.invalid/kept" } });
    expect(feed.status(), await feed.text()).toBe(201);
    feedId = (await feed.json()).id;
    const chosen = { feedSourceId: feedId, verifiedAnswers: true };
    const cleared = { feedSourceId: null, verifiedAnswers: true };
    const choose = async () => expect((await request.patch(`/v1/admin/assistants/${assistant.id}`, { headers, data: { suggestionSources: chosen } })).status()).toBe(200);
    const form = page.getByRole("dialog", { name: `Edit ${name}` });
    const feedField = form.getByLabel("Feed of suggested questions");
    /** Opens the form: the feed it shows (its name, or its id when the form's list does not have it). */
    const open = async (shown) => {
      await page.locator("tr", { hasText: name }).getByRole("button", { name: "Edit" }).click();
      await expect(feedField.locator("option:checked")).toHaveText(shown);
      await expect(form.getByRole("checkbox", { name: /The verified answers visitors use most/ })).toBeChecked();
    };
    /** Changes the greeting, and the feed to None when `none`, saves; what was saved. */
    const save = async (greeting, none = false) => {
      await form.locator('[name="greeting"]').fill(greeting);
      if (none) await feedField.selectOption({ label: "None" });
      await form.getByRole("button", { name: "Save" }).click();
      await expect(form).toBeHidden();
      const saved = await (await request.get(`/v1/admin/assistants/${assistant.id}`, { headers })).json();
      return [saved.greeting, saved.suggestionSources];
    };
    await choose();
    // Listed now: by its name; kept by a save that leaves it, cleared by None.
    await open(feedName);
    expect(await save("Hello from this form")).toEqual(["Hello from this form", chosen]);
    await open(feedName);
    expect(await save("Hello without a feed", true)).toEqual(["Hello without a feed", cleared]);
    // Not in the form's list (chosen just after it was read): by its id, and the same.
    await choose();
    await page.route("**/v1/admin/sources", async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, json: (await response.json()).filter((x) => x.id !== feedId) });
    });
    await open(feedId);
    expect(await save("Hello again")).toEqual(["Hello again", chosen]);
    await open(feedId);
    expect(await save("Hello again without a feed", true)).toEqual(["Hello again without a feed", cleared]);
    // Deleted while the form is open: the save is refused on the feed's field, and None saves.
    await choose();
    await open(feedId);
    expect((await request.delete(`/v1/admin/sources/${feedId}`, { headers })).status()).toBeLessThan(300);
    feedId = null;
    allowConsoleError(page, /status of 400 .*\/v1\/admin\/assistants\/ast_\w+$/);
    await form.locator('[name="greeting"]').fill("Hello at last");
    await form.getByRole("button", { name: "Save" }).click();
    await page.locator("dialog[open]").last().getByRole("button", { name: "Save anyway" }).click();
    const refused = "Feed of suggested questions: this feed no longer exists. Choose another, or None.";
    await expect(form.locator(".notice.error")).toContainText(refused);
    await expect(feedField).toHaveAttribute("aria-invalid", "true");
    await expect(feedField).toBeFocused();
    await expect(form.locator(".hint.bad")).toHaveText(refused);
    expect(await save("Hello at last", true)).toEqual(["Hello at last", cleared]);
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

/**
 * Opens "Write the answer" in Insights for `question`, asked by a visitor, to save into a source of its own and a
 * test set whose cases cannot be added: the answer is saved, then the dialog stays open with the error.
 */
async function writeAnswer(page, baseURL, question, answers) {
  const headers = { authorization: `Bearer ${seed().adminKey}` };
  const [assistant] = await (await page.request.get("/v1/admin/assistants", { headers })).json();
  const stamp = Date.now();
  const source = await (await page.request.post("/v1/admin/sources", { headers, data: { name: `Visitor words ${stamp}`, type: "answers", url: null, access: ["public"], maxPages: 1 } })).json();
  const suite = await (await page.request.post("/v1/admin/evals", { headers, data: { name: `Visitor words ${stamp}`, assistantId: assistant.id } })).json();
  for (const a of answers) expect((await page.request.put(`/v1/admin/sources/${source.id}/answers`, { headers, data: { question: a, answer: "Alle 8." } })).status()).toBe(200);
  await askAsVisitor(page, baseURL, question);
  await signIn(page);
  await openPage(page, "insights");
  await page.locator("tr", { hasText: question.slice(-20, -2) }).first().getByRole("button", { name: "Write the answer" }).click();
  const dialog = page.locator("dialog[open]");
  await dialog.getByLabel("Save in").selectOption({ label: source.name });
  await dialog.locator('textarea[name="answer"]').fill("La piscina chiude alle 21.");
  await dialog.getByLabel("Also add to a test set").selectOption({ label: suite.name });
  allowConsoleError(page, /status of 500 .*\/v1\/admin\/evals\/\w+\/cases$/);
  await page.route(`**/v1/admin/evals/${suite.id}/cases`, (route) => route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: { code: "internal", message: "not now" } }) }));
  const saved = async () => (await (await page.request.get(`/v1/admin/sources/${source.id}/answers`, { headers })).json()).map((a) => [a.question, a.questionFromVisitor]);
  /** Saves and waits for the test set's error. */
  const save = async () => {
    await dialog.locator(".notice.error").evaluateAll((n) => n.forEach((e) => e.remove()));
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(dialog.locator(".notice.error")).toBeVisible();
  };
  const cleanup = async () => {
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await page.request.delete(`/v1/admin/evals/${suite.id}`, { headers });
    await page.request.delete(`/v1/admin/sources/${source.id}`, { headers });
  };
  return { dialog, save, saved, cleanup, unroute: () => page.unroute(`**/v1/admin/evals/${suite.id}/cases`) };
}

test("keeps a visitor's question marked when its first line only gains a heading mark; saving again after a later step failed takes a rewrite", async ({ page, baseURL }) => {
  const question = "quando chiude la piscina di monte chiaro??";
  const w = await writeAnswer(page, baseURL, question, []);
  try {
    const mark = w.dialog.getByText(VISITOR_WORDS);
    // The server stores the line without the mark (or the blank line before it): still the visitor's words.
    await w.dialog.locator('textarea[name="question"]').fill(`\n# ${question}`);
    await expect(mark).toBeVisible();
    await w.save();
    expect(await w.saved()).toEqual([[question, true]]);
    // Rewritten, then saved again (the test set still failing): the same answer, now in the team's words.
    const rewritten = "Orari della piscina di Monte Chiaro";
    await w.dialog.locator('textarea[name="question"]').fill(rewritten);
    await expect(mark).toBeHidden();
    await w.save();
    expect(await w.saved()).toEqual([[rewritten, false]]);
    await w.unroute();
    await w.dialog.getByRole("button", { name: "Save" }).click();
    await expect(w.dialog).toHaveCount(0);
  } finally {
    await w.cleanup();
  }
});

test("adds a visitor's question to the answer the source has, also when saving again after a later step failed", async ({ page, baseURL }) => {
  const question = "quando apre la piscina di valle bassa??";
  const team = "Orari della piscina di Valle Bassa";
  const w = await writeAnswer(page, baseURL, question, [`${team}\n${question}`]);
  try {
    await w.save();
    expect(await w.saved()).toEqual([[`${team}\n${question}`, false]]);
    // Its first line and the lines it had stay; the new wording is added.
    const another = "A che ora apre la piscina di Valle Bassa";
    await w.dialog.locator('textarea[name="question"]').fill(another);
    await w.save();
    expect(await w.saved()).toEqual([[`${team}\n${question}\n${another}`, false]]);
  } finally {
    await w.cleanup();
  }
});

test("the answers editor marks a visitor's question until its first line changes, not for a heading mark or a blank line", async ({ page }) => {
  const headers = { authorization: `Bearer ${seed().adminKey}` };
  const name = `Visitor answers ${Date.now()}`;
  const source = await (await page.request.post("/v1/admin/sources", { headers, data: { name, type: "answers", url: null, access: ["public"], maxPages: 1 } })).json();
  try {
    const question = "Quando apre la biblioteca di Colle Verde?";
    const put = await page.request.put(`/v1/admin/sources/${source.id}/answers`, { headers, data: { question, answer: "Alle 9.", fromVisitor: true } });
    expect(put.status(), await put.text()).toBe(200);
    await signIn(page);
    await openPage(page, "knowledge");
    await page.locator("tr", { hasText: name }).getByRole("button", { name: "Answers" }).click();
    const dialog = page.locator("dialog[open]");
    await dialog.getByRole("row", { name: /Colle Verde/ }).getByRole("button", { name: "Edit" }).click();
    const mark = dialog.getByText(VISITOR_WORDS);
    const field = dialog.locator('textarea[name="question"]');
    await expect(mark).toBeVisible();
    for (const same of [`# ${question}`, `\n${question}\nOrari della biblioteca`]) {
      await field.fill(same);
      await expect(mark, same).toBeVisible();
    }
    await field.fill("Orari della biblioteca di Colle Verde");
    await expect(mark).toBeHidden();
    // Saved with only a heading mark added: the server keeps the mark too.
    await field.fill(`## ${question}`);
    await dialog.getByRole("button", { name: "Save answer" }).click();
    await expect(dialog.getByText("Saved.")).toBeVisible();
    const [saved] = await (await page.request.get(`/v1/admin/sources/${source.id}/answers`, { headers })).json();
    expect(saved).toMatchObject({ question, questionFromVisitor: true });
  } finally {
    await page.request.delete(`/v1/admin/sources/${source.id}`, { headers });
  }
});
