// The console with the keyboard, assistive technology and quick clicks: where the focus goes, what screen readers are
// told, and which form opens.
import AxeBuilder from "@axe-core/playwright";
import { allowConsoleError, expect, openPage, seed, signIn, signInAs, test, title, withTestDatabase } from "./helpers.js";

test("the skip link jumps over the menu to the page and is a skip link to axe (region)", async ({ page }) => {
  await signIn(page);
  for (const view of ["overview", "assistants"]) {
    await openPage(page, view);
    // Content outside every landmark: only a skip link with a target of its own is allowed there.
    const { violations } = await new AxeBuilder({ page }).withRules(["region"]).analyze();
    expect(violations.flatMap((v) => v.nodes.map((n) => n.html)), view).toEqual([]);
  }
  // The first Tab on a page just loaded.
  await page.reload();
  await expect(title(page)).toBeVisible();
  await page.keyboard.press("Tab");
  const skip = page.getByRole("link", { name: "Skip to main content" });
  await expect(skip).toBeFocused();
  await expect(skip).toBeInViewport();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("main")).toBeFocused();
  // The page stays as it was: the hash router does not take the link for a page.
  await expect(page).toHaveURL(/#\/assistants$/);
});

test("a dialog opens on its first field, or on its title when it has nothing to change", async ({ page }) => {
  await signIn(page);
  await openPage(page, "assistants");
  await page.getByRole("button", { name: "Edit" }).first().click();
  await expect(page.getByRole("dialog").getByRole("textbox", { name: /^Name\b/ })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);

  await openPage(page, "widgets");
  await page.getByRole("button", { name: "Embed" }).first().click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading").first()).toBeFocused();
  // From the title, Tab goes on to the dialog's controls.
  await page.keyboard.press("Tab");
  await expect(dialog.getByRole("button", { name: "Close" }).first()).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
});

test("a busy button keeps the keyboard focus, after a save and when the dialog it opened closes", async ({ page }) => {
  await signIn(page);
  await openPage(page, "settings");
  const save = page.getByRole("main").getByRole("button", { name: "Save" }).first();
  // The save waits until released: meanwhile the button says it is busy, keeps the focus and ignores presses.
  let release;
  const held = new Promise((r) => (release = r));
  let saves = 0;
  await page.route("**/v1/admin/settings", async (route) => {
    if (route.request().method() !== "PATCH") return route.fallback();
    saves++;
    await held;
    return route.fallback();
  });
  await save.focus();
  await page.keyboard.press("Enter");
  await expect(save).toHaveAttribute("aria-busy", "true");
  await expect(save).toHaveAttribute("aria-disabled", "true");
  await expect(save).toBeFocused();
  await page.keyboard.press("Enter");
  release();
  await expect(page.getByRole("main").getByText("Saved.", { exact: true })).toBeVisible();
  expect(saves).toBe(1);
  await expect(save).not.toHaveAttribute("aria-busy");
  await expect(save).not.toHaveAttribute("aria-disabled");
  await expect(save).toBeFocused();

  // A dialog opened from a busy button (a confirmation) gives the focus back to it when it closes.
  await openPage(page, "widgets");
  const rotate = page.getByRole("button", { name: "Rotate secret" }).first();
  await rotate.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(rotate).toBeFocused();
});

test("a busy button ignores the clicks its own handler does not guard: Import CSV while a file is imported", async ({ page }) => {
  const headers = { authorization: `Bearer ${seed().adminKey}` };
  const source = await (await page.request.post("/v1/admin/sources", { headers, data: { name: "Import busy e2e", type: "answers" } })).json();
  try {
    await signIn(page);
    await openPage(page, "knowledge");
    await page.getByRole("row").filter({ hasText: "Import busy e2e" }).getByRole("button", { name: "Answers" }).click();
    const importButton = page.getByRole("dialog").getByRole("button", { name: "Import CSV" });
    // The import waits until released.
    let release;
    const held = new Promise((r) => (release = r));
    await page.route(`**/v1/admin/sources/${source.id}/answers**`, async (route) => {
      if (route.request().method() !== "GET") await held;
      return route.fallback();
    });
    const [chooser] = await Promise.all([page.waitForEvent("filechooser"), importButton.click()]);
    await chooser.setFiles({ name: "answers.csv", mimeType: "text/csv", buffer: Buffer.from("question,answer\nWhen do you open?,At 8.\n") });
    await expect(importButton).toHaveAttribute("aria-busy", "true");
    let reopened = false;
    page.on("filechooser", () => (reopened = true));
    // Playwright waits for a button marked aria-disabled to be enabled before it clicks; a person's click does not.
    await importButton.click({ force: true });
    await page.waitForTimeout(500);
    expect(reopened, "the file picker opened again during the import").toBe(false);
    release();
    await expect(importButton).not.toHaveAttribute("aria-busy");
    await importButton.click();
    await expect.poll(() => reopened).toBe(true);
  } finally {
    await page.request.delete(`/v1/admin/sources/${source.id}`, { headers });
  }
});

test("Edit and New open one form at a time: clicks while a form is being read are ignored", async ({ page }) => {
  await signIn(page);
  const headers = { authorization: `Bearer ${seed().adminKey}` };
  for (const [view, items, newLabel] of [
    ["assistants", "/v1/admin/assistants", "New assistant"],
    ["widgets", "/v1/admin/widgets", "New widget"],
  ]) {
    const [first] = await (await page.request.get(items, { headers })).json();
    // The item's read waits until released, as on a slow network.
    let release;
    const held = new Promise((r) => (release = r));
    const path = `**${items}/${first.id}`;
    await page.route(path, async (route) => {
      if (route.request().method() === "GET") await held;
      return route.fallback();
    });
    await openPage(page, view);
    await page.getByRole("row").filter({ has: page.getByText(first.name, { exact: true }) }).getByRole("button", { name: "Edit" }).click();
    await page.getByRole("button", { name: newLabel }).click();
    // New reads nothing held: with its own guard it would open its form now.
    await page.waitForTimeout(1000);
    await expect(page.getByRole("dialog"), view).toHaveCount(0);
    release();
    await expect(page.getByRole("dialog", { name: `Edit ${first.name}` })).toBeVisible();
    await page.waitForTimeout(500);
    await expect(page.getByRole("dialog"), view).toHaveCount(1);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await page.unroute(path);
    // Once it is closed, New opens its form again.
    await page.getByRole("button", { name: newLabel }).click();
    await expect(page.getByRole("dialog", { name: newLabel })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
  }
});

test("a dialog being read gives way: leaving the page, another dialog, the page's other buttons, no answer in time", async ({ page }) => {
  // Time runs as usual, and can jump ahead.
  await page.clock.install();
  await signIn(page);
  const headers = { authorization: `Bearer ${seed().adminKey}` };
  const [assistant] = await (await page.request.get("/v1/admin/assistants", { headers })).json();
  const [widget] = await (await page.request.get("/v1/admin/widgets", { headers })).json();
  // A read waits until released, as on a slow network or a server that hangs.
  const holds = [];
  const hold = async (url) => {
    let release;
    const held = new Promise((r) => (release = r));
    holds.push(release);
    await page.unroute(url);
    await page.route(url, async (route) => {
      if (route.request().method() === "GET") await held;
      return route.fallback();
    });
    return release;
  };
  const item = (items, id) => `**/v1/admin/${items}/${id}`;
  const row = (name) => page.getByRole("row").filter({ has: page.getByText(name, { exact: true }) });
  const dialogs = page.getByRole("dialog");
  const closeAll = async () => {
    await page.keyboard.press("Escape");
    await expect(dialogs).toHaveCount(0);
  };
  try {
    // Leaving the page gives the form up: it does not open when its read ends after the person came back.
    let release = await hold(item("assistants", assistant.id));
    await openPage(page, "assistants");
    await row(assistant.name).getByRole("button", { name: "Edit" }).click();
    await openPage(page, "overview");
    await openPage(page, "assistants");
    release();
    await page.waitForTimeout(1000);
    await expect(dialogs).toHaveCount(0);
    // Nor does it hold the page shown since: New opens at once.
    release = await hold(item("assistants", assistant.id));
    await row(assistant.name).getByRole("button", { name: "Edit" }).click();
    await openPage(page, "overview");
    await openPage(page, "assistants");
    await page.getByRole("button", { name: "New assistant" }).click();
    await expect(page.getByRole("dialog", { name: "New assistant" })).toBeVisible();
    await closeAll();
    release();

    // A dialog that needs no read (History, a confirmation) opens over nothing: the dialog being read gives way to it.
    for (const [view, url, ask, other, otherDialog] of [
      ["assistants", item("assistants", assistant.id), () => row(assistant.name).getByRole("button", { name: "Edit" }), () => row(assistant.name).getByRole("button", { name: "History" }), `History of ${assistant.name}`],
      ["assistants", "**/v1/admin/assistant-templates**", () => page.getByRole("button", { name: "Quick setup" }), () => row(assistant.name).getByRole("button", { name: "History" }), `History of ${assistant.name}`],
      ["widgets", `**/v1/admin/widgets/${widget.id}/snippet`, () => row(widget.name).getByRole("button", { name: "Embed" }), () => row(widget.name).getByRole("button", { name: "Rotate secret" }), "Please confirm"],
    ]) {
      release = await hold(url);
      await openPage(page, view);
      await ask().click();
      await other().click();
      await expect(page.getByRole("dialog", { name: otherDialog })).toBeVisible();
      release();
      await page.waitForTimeout(1000);
      await expect(dialogs, url).toHaveCount(1);
      await closeAll();
    }

    // The page's other buttons that read first wait for the form asked first.
    for (const [view, items, first, other] of [
      ["assistants", "assistants", assistant, () => page.getByRole("button", { name: "Quick setup" })],
      ["widgets", "widgets", widget, () => row(widget.name).getByRole("button", { name: "Embed" })],
    ]) {
      release = await hold(item(items, first.id));
      await openPage(page, view);
      await row(first.name).getByRole("button", { name: "Edit" }).click();
      await other().click();
      await page.waitForTimeout(1000);
      await expect(dialogs, view).toHaveCount(0);
      release();
      await expect(page.getByRole("dialog", { name: `Edit ${first.name}` })).toBeVisible();
      await page.waitForTimeout(500);
      await expect(dialogs, view).toHaveCount(1);
      await closeAll();
    }

    // A read with no answer: after a while the person is told, and the page's buttons work again.
    release = await hold(item("widgets", widget.id));
    await row(widget.name).getByRole("button", { name: "Edit" }).click();
    await page.clock.fastForward(31_000);
    await expect(page.getByRole("dialog", { name: "Something went wrong" })).toContainText("The server did not answer in time. Try again.");
    await closeAll();
    await page.getByRole("button", { name: "New widget" }).click();
    await expect(page.getByRole("dialog", { name: "New widget" })).toBeVisible();
    await closeAll();
    // The read given up opens nothing when it ends.
    release();
    await page.waitForTimeout(1000);
    await expect(dialogs).toHaveCount(0);
  } finally {
    for (const release of holds) release();
  }
});

test("Run and Run all give the focus to the run they started", async ({ page }) => {
  const headers = { authorization: `Bearer ${seed().adminKey}` };
  const a = await (await page.request.post("/v1/admin/assistants", { headers, data: { name: "Run focus e2e", followUps: false, queryRewrite: false } })).json();
  for (const name of ["Run focus first", "Run focus second"]) {
    const suite = await (await page.request.post("/v1/admin/evals", { headers, data: { name, assistantId: a.id } })).json();
    expect((await page.request.post(`/v1/admin/evals/${suite.id}/cases`, { headers, data: { cases: [{ question: "When is the office open?" }] } })).status()).toBe(201);
  }
  try {
    await signIn(page);
    await openPage(page, "assistants");
    await page.getByRole("row").filter({ hasText: "Run focus e2e" }).getByRole("button", { name: "Edit" }).click();
    await page.getByRole("dialog").getByLabel("Model alias").selectOption("fast");
    await page.getByRole("dialog").getByRole("button", { name: "Save" }).click();
    const offer = page.getByRole("dialog", { name: "Run the quality tests again?" });
    const line = (name) => offer.getByRole("listitem").filter({ hasText: name });
    await line("Run focus first").getByRole("button", { name: "Run" }).focus();
    await page.keyboard.press("Enter");
    await expect(line("Run focus first").getByRole("link", { name: "Started: open" })).toBeFocused();
    const all = offer.getByRole("button", { name: "Run all" });
    await all.focus();
    await page.keyboard.press("Enter");
    await expect(line("Run focus second").getByRole("link", { name: "Started: open" })).toBeVisible();
    // Nothing is left to run: the button is off, and the focus is on the first run started, not lost to the page.
    await expect(all).toBeDisabled();
    await expect(line("Run focus first").getByRole("link", { name: "Started: open" })).toBeFocused();
  } finally {
    await page.request.delete(`/v1/admin/assistants/${a.id}`, { headers });
  }
});

test("a dialog that refreshes its page when it closes gives the focus back to the button that opened it", async ({ page }) => {
  const headers = { authorization: `Bearer ${seed().adminKey}` };
  const source = await (await page.request.post("/v1/admin/sources", { headers, data: { name: "Focus back e2e", type: "answers" } })).json();
  try {
    await signIn(page);
    for (const [view, rowText, name] of [
      ["assistants", null, "Quick setup"],
      ["knowledge", "Focus back e2e", "Answers"],
      ["knowledge", "Getting started (demo)", "Upload files"],
    ]) {
      await openPage(page, view);
      const scope = rowText ? page.getByRole("row").filter({ hasText: rowText }) : page.getByRole("main");
      const button = scope.getByRole("button", { name, exact: true });
      const opened = await button.elementHandle();
      await button.focus();
      await page.keyboard.press("Enter");
      await expect(page.getByRole("dialog")).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(page.getByRole("dialog")).toHaveCount(0);
      // The page is drawn again: the button on it now has the focus.
      await expect.poll(() => opened.evaluate((el) => el.isConnected), name).toBe(false);
      await expect(button, name).toBeFocused();
    }
  } finally {
    await page.request.delete(`/v1/admin/sources/${source.id}`, { headers });
  }
});

test("a dialog given up frees the page's buttons at once and says nothing when its read fails", async ({ page }) => {
  await signIn(page);
  const headers = { authorization: `Bearer ${seed().adminKey}` };
  const [assistant] = await (await page.request.get("/v1/admin/assistants", { headers })).json();
  const url = `**/v1/admin/assistants/${assistant.id}`;
  // The assistant's read waits until released, then answers or fails.
  let release;
  let fail = false;
  await page.route(url, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    await new Promise((r) => (release = r));
    if (fail) return route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: { code: "internal_error", message: "boom" } }) });
    return route.fallback();
  });
  allowConsoleError(page, /status of 500/);
  const row = page.getByRole("row").filter({ has: page.getByText(assistant.name, { exact: true }) });
  const edit = row.getByRole("button", { name: "Edit" });
  const history = page.getByRole("dialog", { name: `History of ${assistant.name}` });
  try {
    await openPage(page, "assistants");
    // Edit is given up for History: once History is closed, New opens while Edit's read still waits.
    await edit.click();
    await row.getByRole("button", { name: "History" }).click();
    await expect(history).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(edit).not.toHaveAttribute("aria-busy");
    await page.getByRole("button", { name: "New assistant" }).click();
    await expect(page.getByRole("dialog", { name: "New assistant" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    release();

    // Edit is given up for History, then its read fails: no error over History.
    fail = true;
    release = undefined;
    await edit.click();
    await row.getByRole("button", { name: "History" }).click();
    await expect(history).toBeVisible();
    await expect.poll(() => typeof release).toBe("function");
    release();
    await page.waitForTimeout(1000);
    await expect(page.getByRole("dialog")).toHaveCount(1);
    await expect(history).toBeVisible();
    await page.keyboard.press("Escape");
  } finally {
    release?.();
  }
});

test("a page drawn again keeps the focus near where it was: a control switched off or changed, a row deleted", async ({ page }) => {
  const headers = { authorization: `Bearer ${seed().adminKey}` };
  const email = `focus-${Date.now()}@example.com`;
  const user = await (await page.request.post("/v1/admin/users", { headers, data: { email, name: "Focus toggle e2e", role: "viewer" } })).json();
  const made = await page.request.post("/v1/admin/sources", { headers, data: { name: "Focus sync e2e", type: "website", url: "https://focus-sync.invalid/" } });
  expect(made.status(), await made.text()).toBe(201);
  const source = await made.json();
  const gone = await (await page.request.post("/v1/admin/sources", { headers, data: { name: "Focus delete e2e", type: "answers" } })).json();
  try {
    await signIn(page);
    // Team: Disable (asked first) and Enable draw the page again and give the focus to the person's row, both ways;
    // after Enable not to the set-password link that came back where Enable was, which a second Enter would send.
    await openPage(page, "team");
    const person = page.getByRole("row").filter({ hasText: email });
    await expect(person.getByRole("button", { name: /^(Send set-password link|Copy link)$/ })).toBeVisible();
    await person.getByRole("button", { name: "Disable" }).focus();
    await page.keyboard.press("Enter");
    await page.getByRole("dialog").getByRole("button", { name: "Disable" }).click();
    await expect(person.getByRole("button", { name: "Enable" })).toBeVisible();
    await expect(person).toBeFocused();
    await person.getByRole("button", { name: "Enable" }).focus();
    await page.keyboard.press("Enter");
    await expect(person.getByRole("button", { name: /^(Send set-password link|Copy link)$/ })).toBeVisible();
    await expect(person).toBeFocused();

    // Knowledge: Sync is switched off while the sync runs (the list says so until the end of the test): the focus goes
    // to the control before it in the row, and stays there while the page redraws itself.
    const status = async () => (await (await page.request.get(`/v1/admin/sources/${source.id}`, { headers })).json()).status;
    await expect.poll(status, { timeout: 30_000 }).toBe("failed");
    await openPage(page, "knowledge");
    await page.route("**/v1/admin/sources", async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      const response = await route.fetch();
      const list = (await response.json()).map((s) => (s.id === source.id ? { ...s, status: "running" } : s));
      await route.fulfill({ response, json: list });
    });
    const syncRow = page.getByRole("row").filter({ hasText: "Focus sync e2e" });
    const sync = syncRow.getByRole("button", { name: "Sync" });
    const before = await sync.elementHandle();
    await sync.focus();
    await page.keyboard.press("Enter");
    await expect.poll(() => before.evaluate((el) => el.isConnected)).toBe(false);
    await expect(sync).toBeDisabled();
    await expect(syncRow.getByRole("button", { name: "Edit" })).toBeFocused();
    await page.waitForTimeout(3500);
    await expect(syncRow.getByRole("button", { name: "Edit" })).toBeFocused();
    await page.unroute("**/v1/admin/sources");

    // A row deleted: the page's title takes the focus.
    await openPage(page, "overview");
    await openPage(page, "knowledge");
    await page.getByRole("row").filter({ hasText: "Focus delete e2e" }).getByRole("button", { name: "Delete" }).focus();
    await page.keyboard.press("Enter");
    await page.getByRole("dialog").getByRole("button", { name: "Delete" }).click();
    await expect(page.getByRole("row").filter({ hasText: "Focus delete e2e" })).toHaveCount(0);
    await expect(page.getByRole("heading", { level: 1, name: "Knowledge" })).toBeFocused();
  } finally {
    await page.request.delete(`/v1/admin/users/${user.id}`, { headers });
    await page.request.delete(`/v1/admin/sources/${source.id}`, { headers });
    await page.request.delete(`/v1/admin/sources/${gone.id}`, { headers });
  }
});

test("a page that redraws itself keeps what was being typed in its search box", async ({ page }) => {
  await signIn(page);
  await openPage(page, "knowledge");
  // A source that syncs: Knowledge redraws itself every 3 seconds.
  await page.route("**/v1/admin/sources", async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const response = await route.fetch();
    const [first, ...rest] = await response.json();
    await route.fulfill({ response, json: [{ ...first, status: "running" }, ...rest] });
  });
  await openPage(page, "overview");
  await openPage(page, "knowledge");
  const query = page.getByRole("searchbox", { name: "Query" });
  const before = await query.elementHandle();
  await query.click();
  await page.keyboard.type("office ho");
  await expect.poll(() => before.evaluate((el) => el.isConnected), { timeout: 10_000 }).toBe(false);
  await page.keyboard.type("urs");
  await expect(query).toHaveValue("office hours");
  await expect(query).toBeFocused();
  await page.unroute("**/v1/admin/sources");
});

test("a page drawn again after a save shows what the server has, not the text sent: Invite, Restore the default look, Remove single sign-on", async ({ page }) => {
  const headers = { authorization: `Bearer ${seed().adminKey}` };
  const email = `invited-${Date.now()}@example.com`;
  const shown = page.locator("section.page:not(.pending)");
  try {
    await signIn(page);
    // Team > Invite: the form is empty again for the next person (the same address again would be refused).
    await openPage(page, "team");
    const invite = shown.locator("form", { has: page.getByRole("button", { name: "Invite", exact: true }) });
    await invite.locator('input[name="email"]').fill(email);
    await invite.locator('input[name="name"]').fill("Invited e2e");
    await invite.getByRole("button", { name: "Invite", exact: true }).click();
    await expect(shown.getByRole("row").filter({ hasText: email })).toBeVisible();
    await expect(invite.locator('input[name="email"]')).toHaveValue("");
    await expect(invite.locator('input[name="name"]')).toHaveValue("");

    // Settings > Restore the default look: the name, subtitle, support contact and colour code set before are gone.
    const brand = { name: "Comune e2e", subtitle: "Ufficio e2e", supportContact: "URP 1234", accentColor: "#0b5394" };
    const set = await page.request.patch("/v1/admin/settings", { headers, data: { brand } });
    expect(set.status(), await set.text()).toBe(200);
    await openPage(page, "settings");
    await expect(shown.locator('input[name="brand.name"]')).toHaveValue(brand.name);
    await shown.getByRole("button", { name: "Restore the default look" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Restore", exact: true }).click();
    for (const name of Object.keys(brand)) await expect(shown.locator(`input[name="brand.${name}"]`)).toHaveValue("");

    // Team > Remove single sign-on: its fields are empty, as before it was set up.
    await withTestDatabase((sql) => sql`
      INSERT INTO sso_configs (tenant_id, enabled, issuer, client_id, allowed_domains)
      SELECT id, true, 'https://login.example.com', 'console', '{example.com}' FROM tenants`);
    await openPage(page, "team");
    const sso = shown.locator("form", { has: page.locator('input[name="issuer"]') });
    await expect(sso.locator('input[name="issuer"]')).toHaveValue("https://login.example.com");
    await sso.getByRole("button", { name: "Remove single sign-on" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Remove single sign-on" }).click();
    await expect(sso.getByRole("button", { name: "Remove single sign-on" })).toHaveCount(0);
    for (const name of ["issuer", "clientId", "allowedDomains"]) await expect(sso.locator(`input[name="${name}"]`)).toHaveValue("");
  } finally {
    await withTestDatabase((sql) => sql`DELETE FROM sso_configs`);
    await page.request.patch("/v1/admin/settings", { headers, data: { brand: { name: null, subtitle: null, supportContact: null, accentColor: null } } });
    const users = await (await page.request.get("/v1/admin/users", { headers })).json();
    for (const u of users.filter((x) => x.email === email)) await page.request.delete(`/v1/admin/users/${u.id}`, { headers });
  }
});

test("a draft kept through a redraw stays unsaved: the next redraw keeps it and leaving the page asks first", async ({ page }) => {
  const headers = { authorization: `Bearer ${seed().adminKey}` };
  const email = `draft-row-${Date.now()}@example.com`;
  const user = await (await page.request.post("/v1/admin/users", { headers, data: { email, name: "Draft row e2e", role: "viewer" } })).json();
  const shown = page.locator("section.page:not(.pending)");
  try {
    await signIn(page);
    await openPage(page, "team");
    const invite = shown.locator("form", { has: page.getByRole("button", { name: "Invite", exact: true }) });
    await invite.locator('input[name="email"]').fill("not-sent-yet@example.com");
    await invite.locator('input[name="name"]').fill("Not sent yet");
    // Two actions on a row, each drawing the page again: the Invite form keeps what was typed both times.
    const person = shown.getByRole("row").filter({ hasText: email });
    await person.getByRole("button", { name: "Disable" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Disable" }).click();
    await expect(person.getByRole("button", { name: "Enable" })).toBeVisible();
    await person.getByRole("button", { name: "Enable" }).click();
    await expect(person.getByRole("button", { name: "Disable" })).toBeVisible();
    await expect(invite.locator('input[name="email"]')).toHaveValue("not-sent-yet@example.com");
    await expect(invite.locator('input[name="name"]')).toHaveValue("Not sent yet");
    // Still not sent: another page asks first.
    await page.locator('.nav [data-view="overview"]').click();
    const ask = page.locator("dialog[open]").last();
    await expect(ask).toContainText("You have changes that are not saved. Leave without saving them?");
    await ask.getByRole("button", { name: "Leave without saving" }).click();
    await expect(page).toHaveURL(/#\/overview$/);
  } finally {
    await page.request.delete(`/v1/admin/users/${user.id}`, { headers });
  }
});

test("a read-only field is never taken for a draft:an Admin's single sign-on shows what the server has after a redraw", async ({ page }) => {
  const headers = { authorization: `Bearer ${seed().adminKey}` };
  const email = `read-only-${Date.now()}@example.com`;
  const user = await (await page.request.post("/v1/admin/users", { headers, data: { email, name: "Read-only e2e", role: "viewer" } })).json();
  const shown = page.locator("section.page:not(.pending)");
  await withTestDatabase((sql) => sql`
    INSERT INTO sso_configs (tenant_id, enabled, issuer, client_id, allowed_domains)
    SELECT id, true, 'https://login.example.com', 'console', '{example.com}' FROM tenants`);
  try {
    await signInAs(page, "admin");
    await openPage(page, "team");
    const sso = shown.locator("form", { has: page.locator('input[name="issuer"]') });
    await expect(sso.locator('input[name="issuer"]')).toHaveValue("https://login.example.com");
    await expect(sso.locator('input[name="allowedDomains"]')).toHaveValue("example.com");
    // An Owner empties the allowed domains meanwhile (without a provider an Admin gets no form at all); the Admin's
    // next action draws the page again.
    await withTestDatabase((sql) => sql`UPDATE sso_configs SET allowed_domains = '{}'`);
    const person = shown.getByRole("row").filter({ hasText: email });
    await person.getByRole("button", { name: "Disable" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Disable" }).click();
    await expect(person.getByRole("button", { name: "Enable" })).toBeVisible();
    await expect(sso.locator('input[name="allowedDomains"]')).toHaveValue("");
    await expect(sso.locator('input[name="issuer"]')).toHaveValue("https://login.example.com");
  } finally {
    await withTestDatabase((sql) => sql`DELETE FROM sso_configs`);
    await page.request.delete(`/v1/admin/users/${user.id}`, { headers });
  }
});

test("Overview's Quick setup opens one dialog on a double click during a slow read", async ({ page }) => {
  await signIn(page);
  // No website allowed yet: the Overview offers Quick setup.
  await page.route("**/v1/admin/widgets", (route) => (route.request().method() === "GET" ? route.fulfill({ json: [] }) : route.fallback()));
  let release;
  const held = new Promise((r) => (release = r));
  await page.route("**/v1/admin/assistant-templates**", async (route) => {
    await held;
    return route.fallback();
  });
  try {
    await openPage(page, "knowledge");
    await openPage(page, "overview");
    const quick = page.getByRole("main").getByRole("button", { name: "Quick setup" });
    await quick.click();
    await quick.click({ force: true });
    release();
    await expect(page.getByRole("dialog", { name: "Quick setup" })).toBeVisible();
    await page.waitForTimeout(1000);
    await expect(page.getByRole("dialog")).toHaveCount(1);
    await page.keyboard.press("Escape");
  } finally {
    release();
  }
});
