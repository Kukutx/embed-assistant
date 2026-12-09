// The console with the keyboard, assistive technology and quick clicks: where the focus goes, what screen readers are
// told, and which form opens.
import AxeBuilder from "@axe-core/playwright";
import { expect, openPage, seed, signIn, test, title } from "./helpers.js";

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
