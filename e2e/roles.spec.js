import { expect, expectAccessible, menuViews, openPage, seed, signIn, signInAs, test, title, withTestDatabase } from "./helpers.js";

/** Fails on any refused or failed admin API call the pages make. */
function watchApi(page) {
  const failed = [];
  page.on("response", (r) => {
    if (r.url().includes("/v1/admin/") && r.status() >= 400) failed.push(`${r.request().method()} ${new URL(r.url()).pathname} → ${r.status()}`);
  });
  return failed;
}

test("a viewer opens every page of their menu without a refusal", async ({ page }) => {
  const failed = watchApi(page);
  await signInAs(page, "viewer");
  const views = await menuViews(page);
  // Statistics and configuration to read; no conversations, team, audit log or settings.
  expect(views).toEqual(["overview", "insights", "assistants", "models", "knowledge", "actions", "playbooks", "mcp", "evals", "widgets", "webhooks"]);
  for (const view of views) {
    await openPage(page, view);
    await expect(title(page)).toHaveText(await page.locator(`.nav [data-view="${view}"]`).innerText());
    await expect(page.locator("section.page:not(.pending) .notice.error")).toHaveCount(0);
  }
  await openPage(page, "insights");
  // The figures stay; the lists that quote visitors are replaced by one card that says why.
  await expect(page.getByRole("heading", { name: "What visitors wrote" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Knowledge gaps" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Top questions" })).toHaveCount(0);
  await expectAccessible(page);
  // A page outside the menu, typed in the address bar, shows the first page instead.
  await page.goto("/admin/#/conversations");
  await expect(title(page)).toHaveText("Overview");
  await page.goto("/admin/#/settings");
  await page.reload();
  await expect(title(page)).toHaveText("Overview");
  expect(failed).toEqual([]);
});

test("read-only roles see no stray \"null\" on any page or in the verified answers", async ({ page }) => {
  const headers = { authorization: `Bearer ${seed().adminKey}` };
  const made = await page.request.post("/v1/admin/sources", { headers, data: { name: "Answers e2e", type: "answers" } });
  expect(made.status(), await made.text()).toBe(201);
  const source = await made.json();
  try {
    await signInAs(page, "viewer");
    // A control left out for this role must leave nothing: append() writes null as the text "null", on a line of its own
    // between blocks (getByText cannot see a bare text node next to elements, the rendered text can).
    const strayNull = /^\s*(null\s*)+$/m;
    for (const view of await menuViews(page)) {
      await openPage(page, view);
      await expect(page.getByRole("main"), view).not.toContainText(strayNull, { useInnerText: true });
    }
    await openPage(page, "knowledge");
    await page.getByRole("row").filter({ has: page.getByText("Answers e2e", { exact: true }) }).getByRole("button", { name: "Answers" }).click();
    const dialog = page.getByRole("dialog", { name: "Answers e2e · verified answers" });
    await expect(dialog.getByRole("button", { name: "Export CSV" })).toBeVisible();
    await expect(dialog).not.toContainText(strayNull, { useInnerText: true });
  } finally {
    await page.request.delete(`/v1/admin/sources/${source.id}`, { headers });
  }
});

test("an admin is not offered the owner-only controls, and an owner is", async ({ page, browser }) => {
  const failed = watchApi(page);
  await signInAs(page, "admin");
  await openPage(page, "assistants");
  await expect(page.locator("main").getByRole("button", { name: "Edit" }).first()).toBeVisible();
  await expect(page.locator("main").getByRole("button", { name: "Delete" })).toHaveCount(0);
  await expect(page.locator(".owner-note")).toHaveText("Only an Owner can delete an assistant: its widgets and all their conversations are deleted with it.");
  await expectAccessible(page);
  await openPage(page, "widgets");
  await expect(page.locator("main").getByRole("button", { name: "Delete" })).toHaveCount(0);
  await expect(page.locator(".owner-note")).toContainText("Only an Owner can delete a widget");
  await openPage(page, "settings");
  const retention = page.locator('input[name="retentionDays"]');
  await expect(retention).toHaveAttribute("readonly", "");
  await expect(page.locator("label", { has: retention })).toContainText("Only an Owner can change how long conversations are kept.");
  await openPage(page, "team");
  await expect(page.locator("form select[name=role] option")).toContainText(["Viewer: statistics only, no conversations"]);
  await expect(page.locator("form select[name=role] option", { hasText: /^Owner/ })).toHaveCount(0);
  // Whoever controls the sign-on provider can sign in as anyone invited: setting it up is for an owner.
  await expect(page.locator(".owner-note")).toHaveText("Only an Owner can set up single sign-on.");
  await expect(page.locator('input[name="issuer"]')).toHaveCount(0);
  expect(failed).toEqual([]);

  // The admin key acts as an owner: the same controls are there.
  const owner = await browser.newPage();
  await signIn(owner);
  await openPage(owner, "assistants");
  await expect(owner.locator("main").getByRole("button", { name: "Delete" }).first()).toBeVisible();
  await expect(owner.locator(".owner-note")).toHaveCount(0);
  await openPage(owner, "settings");
  await expect(owner.locator('input[name="retentionDays"]')).not.toHaveAttribute("readonly", "");

  // Once set up, an admin sees single sign-on read-only: a wrong client, secret or e-mail domain locks everyone out.
  await withTestDatabase((sql) => sql`
    INSERT INTO sso_configs (tenant_id, enabled, issuer, client_id, allowed_domains)
    SELECT id, true, 'https://login.example.com', 'console', '{example.com}' FROM tenants`);
  try {
    await openPage(page, "overview");
    await openPage(page, "team");
    const sso = page.locator("form", { has: page.locator('input[name="issuer"]') });
    await expect(sso.locator('input[name="issuer"]')).toHaveValue("https://login.example.com");
    for (const name of ["issuer", "clientId", "allowedDomains"]) await expect(sso.locator(`input[name="${name}"]`)).toHaveAttribute("readonly", "");
    await expect(sso.locator('input[name="clientSecret"], select, input[type="checkbox"]')).toHaveCount(3);
    for (const el of await sso.locator('input[name="clientSecret"], select, input[type="checkbox"]').all()) await expect(el).toBeDisabled();
    await expect(sso.getByRole("button")).toHaveCount(0);
    await expect(sso.locator(".owner-note")).toHaveText("Only an Owner can change single sign-on: a wrong setting can lock everyone out of signing in with it.");
    await expectAccessible(page);
    // An owner can change and remove it.
    await openPage(owner, "team");
    const ownerSso = owner.locator("form", { has: owner.locator('input[name="issuer"]') });
    await expect(ownerSso.locator('input[name="clientId"]')).not.toHaveAttribute("readonly", "");
    await expect(ownerSso.getByRole("button", { name: "Save" })).toBeVisible();
    await expect(ownerSso.getByRole("button", { name: "Remove single sign-on" })).toBeVisible();
  } finally {
    await withTestDatabase((sql) => sql`DELETE FROM sso_configs`);
  }
  expect(failed).toEqual([]);
  await owner.close();
});

test("saves a visitor's question copied from Insights with personal data masked", async ({ page, baseURL }) => {
  // A visitor question with an e-mail address that the knowledge does not cover (the demo assistant does not mask).
  const visitor = { origin: baseURL };
  const post = async (path, data, token) => (await page.request.post(path, { headers: { ...visitor, ...(token ? { authorization: `Bearer ${token}` } : {}) }, data })).json();
  const session = (await post("/v1/sessions", { widgetId: seed().widgetId, anonymousId: `e2e-mask-${Date.now()}-abcdefghij` })).token;
  const conv = (await post("/v1/conversations", {}, session)).id;
  const run = (await post(`/v1/conversations/${conv}/runs`, { content: "Scrivo da mario.rossi@esempio.it: quando apre lo sportello di zona?" }, session)).run.id;
  await expect.poll(async () => (await (await page.request.get(`/v1/runs/${run}`, { headers: { ...visitor, authorization: `Bearer ${session}` } })).json()).status).toBe("completed");

  await signIn(page);
  await openPage(page, "insights");
  const row = page.locator("tr", { hasText: "mario.rossi@esempio.it" }).first();
  await row.getByRole("button", { name: "Write the answer" }).click();
  const dialog = page.locator("dialog[open]");
  await dialog.locator('textarea[name="answer"]').fill("Lo sportello apre dal lunedì al venerdì.");
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(dialog).toHaveCount(0);
  const saved = await page.evaluate(async () => {
    const auth = { authorization: `Bearer ${sessionStorage.getItem("embed-assistant-admin-key")}` };
    const sources = await (await fetch("/v1/admin/sources", { headers: auth })).json();
    const answers = await Promise.all(sources.filter((s) => s.type === "answers").map(async (s) => (await fetch(`/v1/admin/sources/${s.id}/answers`, { headers: auth })).json()));
    return answers.flat().map((a) => a.question);
  });
  expect(saved).toContain("Scrivo da [email]: quando apre lo sportello di zona?");
  expect(saved.join("\n")).not.toContain("mario.rossi");
});

test("offers to confirm or withdraw a readiness item only to those who may change the configuration", async ({ page, browser }) => {
  const auth = { authorization: `Bearer ${seed().adminKey}` };
  const a = await (await page.request.post("/v1/admin/assistants", { headers: auth, data: { name: "Readiness roles e2e", disclaimer: "Replies from the front office.", followUps: false, queryRewrite: false } })).json();
  const widgetId = (await (await page.request.post("/v1/admin/widgets", { headers: auth, data: { assistantId: a.id, name: "Readiness roles e2e" } })).json()).widget.id;
  const shown = (await (await page.request.get(`/v1/admin/widgets/${widgetId}/readiness`, { headers: auth })).json()).items.find((i) => i.id === "privacy_review");
  expect((await page.request.post(`/v1/admin/widgets/${widgetId}/readiness/confirm`, { headers: auth, data: { check: "privacy_review", note: "DPO", fingerprint: shown.fingerprint, revision: shown.revision } })).status()).toBe(200);
  const panelOf = async (p) => {
    await p.goto(`/admin/#/widgets?readiness=${widgetId}`);
    const panel = p.locator("dialog[open] section.readiness");
    await expect(panel.locator('[data-check="privacy_review"]')).toContainText("Confirmed by");
    await expect(panel.locator('[data-check="ai_disclosure"]')).toContainText("To do");
    return panel;
  };
  // Whoever may change it: both offered.
  await signIn(page);
  const own = await panelOf(page);
  await expect(own.locator('[data-check="ai_disclosure"]').getByRole("button", { name: "Confirm as intended…" })).toBeVisible();
  await expect(own.locator('[data-check="privacy_review"]').getByRole("button", { name: "Withdraw" })).toBeVisible();
  for (const role of ["editor", "viewer"]) {
    const other = await browser.newPage();
    const failed = watchApi(other);
    await signInAs(other, role);
    const panel = await panelOf(other);
    await expect(panel.getByRole("button", { name: /^Confirm/ }), role).toHaveCount(0);
    await expect(panel.getByRole("button", { name: "Withdraw" }), role).toHaveCount(0);
    expect(failed, role).toEqual([]);
    await other.close();
  }
  await page.request.delete(`/v1/admin/assistants/${a.id}`, { headers: auth });
});
