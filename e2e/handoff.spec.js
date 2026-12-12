import { allowConsoleError, expect, expectAccessible, openPage, signIn, test, withTestDatabase } from "./helpers.js";
import { handoffWidget, openChat } from "./handoff-widget.js";

// Asking before passing a visitor to a person, the wait's limit, cancelling and the office's contacts (1.0.47), as a
// visitor meets them on a website (the demo page, in Italian) and as the team sees them in the console.

const CARD = "Vuoi parlare con un operatore?";
const YES = "Sì, parla con un operatore";
const NO = "No, continua con l'assistente";
const BUSY = "In questo momento gli operatori sono tutti occupati. Puoi continuare a scrivere qui all'assistente.";
const SAID_YES = "Hai chiesto di parlare con un operatore.";
const SAID_NO = "Hai scelto di continuare con l'assistente.";

/** The requests for a person this page sends (POST …/handoff), from now on. */
function requests(page) {
  const sent = [];
  page.on("request", (r) => r.method() === "POST" && /\/v1\/conversations\/[^/]+\/handoff$/.test(new URL(r.url()).pathname) && sent.push(r.postDataJSON()));
  return sent;
}

/** The wait the server ends now (its limit moved into the past): the server's next check, within about 5 s, ends it. */
const expireNow = (id) => withTestDatabase((sql) => sql`UPDATE handoff_waits SET expires_at = now() - interval '1 second' WHERE conversation_id = ${id}`);

test("the person button asks first: Escape and No send nothing, Yes asks; the wait shows the minutes and cancel, also after a reload", async ({ page, request }) => {
  const w = await handoffWidget(request);
  try {
    const { panel, person } = await openChat(page, w.widget.id);
    const sent = requests(page);
    await person.click();
    const card = panel.getByRole("group", { name: CARD });
    await expect(card).toBeFocused();
    await expect(card).toHaveAccessibleDescription("La richiesta arriva al personale dell'ufficio.");
    await expectAccessible(page);
    // Escape is No: the card gives way to a line saying so, the chat stays open, the focus goes back to the input.
    await page.keyboard.press("Escape");
    await expect(card).toHaveCount(0);
    await expect(panel.locator(".ga-system", { hasText: SAID_NO })).toHaveCount(1);
    await expect(panel).toHaveClass(/ga-open/);
    await expect(panel.getByRole("textbox")).toBeFocused();
    await person.click();
    await panel.getByRole("button", { name: NO }).click();
    await expect(card).toHaveCount(0);
    await expect(panel.locator(".ga-system", { hasText: SAID_NO })).toHaveCount(2);
    // Answered with the mouse: what the visitor types next goes into the input (after a tap no keyboard would open).
    await page.keyboard.type("Orari dell'anagrafe");
    await expect(panel.getByRole("textbox")).toHaveValue("Orari dell'anagrafe");
    await panel.getByRole("textbox").fill("");
    // Pressed again, the button shows the same card; Tab reaches both answers.
    await person.click();
    await expect(card).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(panel.getByRole("button", { name: YES })).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(panel.getByRole("button", { name: NO })).toBeFocused();
    expect(sent).toEqual([]);

    await panel.getByRole("button", { name: YES }).click();
    await expect(card).toHaveCount(0);
    await expect(panel.locator(".ga-system", { hasText: SAID_YES })).toHaveCount(1);
    expect(sent).toEqual([{}]);
    // The visitor writes on while waiting, as the strip invites: nothing typed is lost after the click.
    await page.keyboard.type("Quali documenti servono?");
    await expect(panel.getByRole("textbox")).toHaveValue("Quali documenti servono?");
    await panel.getByRole("textbox").fill("");
    // The strip says it, with what the visitor can do meanwhile; the header does not repeat it.
    const strip = panel.locator(".ga-wait");
    await expect(strip).toContainText("In attesa di un operatore");
    await expect(strip).toContainText("Intanto puoi scrivere all'assistente");
    await expect(panel.locator(".ga-subtitle")).not.toContainText("In attesa");
    await expect(strip.getByRole("button", { name: "Annulla la richiesta" })).toBeVisible();
    await expect(person).toHaveAttribute("aria-disabled", "true");
    await expectAccessible(page);

    // Waiting for 5 minutes (the limit is later): a reload says so, by the server's time, and keeps the cancel button.
    const id = await w.conversation(page);
    await withTestDatabase(async (sql) => {
      await sql`UPDATE handoff_waits SET requested_at = requested_at - interval '5 minutes', expires_at = now() + interval '10 minutes' WHERE conversation_id = ${id}`;
      await sql`UPDATE conversations SET handoff_at = handoff_at - interval '5 minutes', handoff_asked_at = handoff_asked_at - interval '5 minutes' WHERE id = ${id}`;
    });
    await page.reload();
    const again = await openChat(page, w.widget.id, { goto: false });
    await expect(again.panel.locator(".ga-wait")).toContainText("In attesa di un operatore da 5 min");
    await expect(again.person).toHaveAttribute("aria-disabled", "true");
    await expect(again.panel.locator(".ga-propose")).toHaveCount(0);
    await expect(again.panel.locator(".ga-system", { hasText: SAID_YES })).toHaveCount(1);

    // Cancelled: the visitor is told once, the button is free, the team sees how it ended.
    await again.panel.getByRole("button", { name: "Annulla la richiesta" }).click();
    await expect(again.panel.locator(".ga-wait")).toBeHidden();
    await expect(again.panel.locator(".ga-system", { hasText: "Hai annullato la richiesta." })).toHaveCount(1);
    await expect(again.person).not.toHaveAttribute("aria-disabled", "true");
    await expect(again.panel.getByRole("textbox")).toBeFocused();
    const conv = await w.admin("GET", `/conversations/${id}`);
    expect([conv.handoffEnded, conv.waitingSince, conv.handoffWaitedSeconds >= 300]).toEqual(["cancelled", null, true]);
    // In the Inbox a visitor's own cancel is no warning.
    await signIn(page);
    await openPage(page, "inbox");
    await page.getByRole("button", { name: "Resolved" }).click();
    const badge = page.locator(".inbox-item .badge", { hasText: "Cancelled by the visitor" }).first();
    await expect(badge).toBeVisible();
    await expect(badge).not.toHaveClass(/warn/);
  } finally {
    await w.remove();
  }
});

test("a typed request shows the card on the assistant's message; Yes asks with the offer; the console shows an offer, not an answer", async ({ page, request }) => {
  const w = await handoffWidget(request);
  try {
    const { panel } = await openChat(page, w.widget.id);
    const sent = requests(page);
    const input = panel.getByRole("textbox");
    await input.fill("Vorrei parlare con un operatore");
    await input.press("Enter");
    const card = panel.locator(".ga-msg-assistant").getByRole("group", { name: CARD });
    await expect(card).toBeVisible();
    // The visitor may go on typing: the card does not take the focus.
    await expect(input).toBeFocused();
    // Not an answer: nothing to rate or copy.
    await expect(panel.locator(".ga-msg-assistant .ga-actions")).toHaveCount(0);
    const id = await w.conversation(page);
    const messages = (await w.admin("GET", `/conversations/${id}/messages`)).items;
    const offer = messages.find((m) => m.role === "assistant");
    expect([offer.content, offer.handoffProposed]).toEqual(["", true]);
    await card.getByRole("button", { name: YES }).focus();
    await page.keyboard.press("Enter");
    await expect(card).toHaveCount(0);
    // With the keyboard the focus goes on to the input (it stays on Yes while the request is sent).
    await expect(input).toBeFocused();
    // The answer stays as a line, then the request's message.
    await expect(panel.locator(".ga-msg-assistant .ga-system")).toHaveText(SAID_YES);
    await expect(panel.locator(".ga-handoff")).toContainText("Ho inoltrato la tua richiesta all'ufficio.");
    expect(sent).toEqual([{ proposalId: offer.id }]);

    await signIn(page);
    await openPage(page, "inbox");
    await page.locator(".inbox-item", { hasText: "Vorrei parlare con un operatore" }).click();
    const bubble = page.locator(".inbox-thread .bubble.ai");
    await expect(bubble.locator(".body")).toHaveText("Asked the visitor whether they want to talk to a person.");
    await expect(bubble.getByRole("button", { name: "Correct this answer" })).toHaveCount(0);
    await expect(page.locator(".inbox-pane .top")).toContainText(/waiting for \d+ min · ends at .+ if nobody joins/);
    await bubble.getByRole("button", { name: "Details" }).click();
    await expect(page.locator("dialog[open]")).toContainText("nothing reached the team before their Yes");
  } finally {
    await w.remove();
  }
});

test("at the limit two pages on the conversation show the busy text and the contacts; a person who joins later still writes", async ({ page, request }) => {
  const w = await handoffWidget(request);
  try {
    const a = await openChat(page, w.widget.id);
    await a.person.click();
    await a.panel.getByRole("button", { name: YES }).click();
    await expect(a.panel.locator(".ga-wait")).toBeVisible();
    const id = await w.conversation(page);
    // A second page of the same browser on the same conversation.
    const other = await page.context().newPage();
    const b = await openChat(other, w.widget.id);
    await expect(b.panel.locator(".ga-wait")).toContainText("In attesa di un operatore");

    await expireNow(id);
    for (const { panel, person } of [a, b]) {
      const busy = panel.locator(".ga-busy");
      await expect(busy).toHaveCount(1, { timeout: 15_000 });
      await expect(busy.locator("> span")).toHaveText(BUSY);
      await expect(busy.locator("a")).toHaveText([/Pagina dei contatti/, /Chiama.*\+39 06 1234 5678/, /Scrivi un'e-mail.*urp@comune\.example\.it/]);
      await expect(busy.locator("a").nth(1)).toHaveAttribute("href", "tel:+390612345678");
      await expect(busy.locator("a").nth(2)).toHaveAttribute("href", "mailto:urp@comune.example.it");
      await expect(panel.locator(".ga-wait")).toBeHidden();
      await expect(person).not.toHaveAttribute("aria-disabled", "true");
    }
    await expectAccessible(page);
    // A reload agrees: the text and the contacts once, the button free.
    await other.reload();
    const c = await openChat(other, w.widget.id, { goto: false });
    await expect(c.panel.locator(".ga-busy")).toHaveCount(1);
    await expect(c.person).not.toHaveAttribute("aria-disabled", "true");
    const conv = await w.admin("GET", `/conversations/${id}`);
    expect([conv.handoffEnded, conv.waitingSince, typeof conv.handoffWaitedSeconds]).toEqual(["expired", null, "number"]);

    // A person who joins after the limit can still write; the visitor sees it while the chat is open.
    await w.admin("POST", `/conversations/${id}/assign`, { displayName: "Maria Rossi" });
    await expect(a.panel.locator(".ga-system").last()).toHaveText("Ti risponde Maria Rossi");
    await w.admin("POST", `/conversations/${id}/reply`, { content: "Buongiorno, la aiuto io." });
    await expect(a.panel.locator(".ga-msg-assistant").last()).toContainText("Buongiorno, la aiuto io.");
    await other.close();
  } finally {
    await w.remove();
  }
});

test("a person who joins just before the limit: no busy text, the visitor writes to them", async ({ page, request }) => {
  const w = await handoffWidget(request);
  try {
    const { panel, person } = await openChat(page, w.widget.id);
    await person.click();
    await panel.getByRole("button", { name: YES }).click();
    await expect(panel.locator(".ga-wait")).toBeVisible();
    const id = await w.conversation(page);
    await withTestDatabase((sql) => sql`UPDATE handoff_waits SET expires_at = now() + interval '2 seconds' WHERE conversation_id = ${id}`);
    await w.admin("POST", `/conversations/${id}/assign`, { displayName: "Maria Rossi" });
    await expect(panel.locator(".ga-system").last()).toHaveText("Ti risponde Maria Rossi");
    await expect(panel.locator(".ga-wait")).toBeHidden();
    // Past the limit and the server's next checks.
    await page.waitForTimeout(9000);
    await expect(panel.locator(".ga-busy")).toHaveCount(0);
    expect((await w.admin("GET", `/conversations/${id}`)).mode).toBe("human");
    const input = panel.getByRole("textbox");
    await input.fill("Grazie, attendo");
    await input.press("Enter");
    await expect.poll(async () => (await w.admin("GET", `/conversations/${id}/messages`)).items.at(-1)?.content).toBe("Grazie, attendo");
  } finally {
    await w.remove();
  }
});

test("with confirmation off the person button asks at once, as before; the limit still applies", async ({ page, request }) => {
  const w = await handoffWidget(request, { confirm: false });
  try {
    const { panel, person } = await openChat(page, w.widget.id);
    const sent = requests(page);
    await person.click();
    await expect(panel.locator(".ga-handoff")).toContainText("Ho inoltrato la tua richiesta all'ufficio.");
    await expect(panel.locator(".ga-propose")).toHaveCount(0);
    expect(sent).toEqual([{}]);
    await expect(panel.locator(".ga-wait")).toContainText("In attesa di un operatore");
    await expireNow(await w.conversation(page));
    await expect(panel.locator(".ga-busy")).toHaveCount(1, { timeout: 15_000 });
  } finally {
    await w.remove();
  }
});

test("the console sets the confirmation, the limit and the office's contacts; the Inbox says how a wait ended", async ({ page, request }) => {
  const w = await handoffWidget(request, { phone: null, email: null });
  try {
    // A visitor who waited until the limit.
    const { panel, person } = await openChat(page, w.widget.id);
    await person.click();
    await panel.getByRole("button", { name: YES }).click();
    await expect(panel.locator(".ga-wait")).toBeVisible();
    const id = await w.conversation(page);
    await expireNow(id);
    await expect(panel.locator(".ga-busy")).toHaveCount(1, { timeout: 15_000 });

    await signIn(page);
    await openPage(page, "assistants");
    await page.getByRole("row", { name: new RegExp(w.assistant.name) }).getByRole("button", { name: "Edit" }).click();
    const dialog = page.locator("dialog[open]");
    const confirm = dialog.getByLabel("Ask for confirmation before passing the visitor to a person");
    await expect(confirm).toBeChecked();
    await expect(confirm).toHaveAccessibleDescription(/nothing reaches the team before Yes/);
    const minutes = dialog.getByLabel("Maximum wait (minutes)");
    await expect(minutes).toHaveValue("3");
    // One choice after the wait for now: a line, not a list.
    await expect(dialog.getByText("Show the office's contacts", { exact: true })).toBeVisible();
    await confirm.uncheck();
    await minutes.fill("5");
    await dialog.getByLabel("Office phone (optional)").fill("+39 06 9876 5432");
    await dialog.getByLabel("Office e-mail (optional)").fill("Anagrafe@Comune.Example.it");
    await dialog.getByRole("button", { name: "Save" }).click();
    // Saved: what its widget still needs opens (this test widget links no privacy notice).
    const readiness = page.locator("dialog[open]", { hasText: "Readiness of Handoff test" });
    await expect(readiness).toBeVisible();
    const saved = (await w.admin("GET", `/assistants/${w.assistant.id}`)).handoff;
    expect([saved.confirm, saved.waitMinutes, saved.afterWait, saved.phone, saved.email]).toEqual([false, 5, "contacts", "+39 06 9876 5432", "anagrafe@comune.example.it"]);
    await page.keyboard.press("Escape");
    await expect(page.locator("dialog[open]")).toHaveCount(0);

    await openPage(page, "inbox");
    await page.getByRole("button", { name: "Resolved" }).click();
    const item = page.locator(".inbox-item").filter({ has: page.locator(".badge", { hasText: "Nobody joined in time" }) }).first();
    await expect(item).toContainText(/waited (\d+ min|less than a minute)/);
    await item.click();
    await expect(page.locator(".inbox-pane .top")).toContainText(/Nobody joined in time · waited/);
    await expect(item.locator(".badge", { hasText: "Nobody joined in time" })).toHaveClass(/warn/);
    // A reply now reaches the visitor only while their chat is open: the reply box says so.
    await expect(page.locator(".inbox-pane")).toContainText("The visitor sees it only if they still have the chat open.");

    // A phone number the server refuses marks its field (the browser logs the refused request).
    allowConsoleError(page, /status of 400 .*\/v1\/admin\/assistants\//);
    await openPage(page, "assistants");
    await page.getByRole("row", { name: new RegExp(w.assistant.name) }).getByRole("button", { name: "Edit" }).click();
    await page.locator("dialog[open]").getByLabel("Office phone (optional)").fill("call us");
    await page.locator("dialog[open]").getByRole("button", { name: "Save" }).click();
    await expect(page.locator('dialog[open] [name="handoff.phone"]')).toHaveAttribute("aria-invalid", "true");
    expect((await w.admin("GET", `/assistants/${w.assistant.id}`)).handoff.phone).toBe("+39 06 9876 5432");
  } finally {
    await w.remove();
  }
});

test("a person joins while the focus is on the assistant's offer: the focus stays in the chat", async ({ page, request }) => {
  const w = await handoffWidget(request);
  try {
    const { panel } = await openChat(page, w.widget.id);
    const input = panel.getByRole("textbox");
    await input.fill("Vorrei parlare con un operatore");
    await input.press("Enter");
    const card = panel.locator(".ga-msg-assistant").getByRole("group", { name: CARD });
    await card.getByRole("button", { name: YES }).focus();
    const id = await w.conversation(page);
    await w.admin("POST", `/conversations/${id}/assign`, { displayName: "Maria Rossi" });
    await expect(panel.locator(".ga-system").last()).toHaveText("Ti risponde Maria Rossi");
    await expect(card).toHaveCount(0);
    await expect(input).toBeFocused();
  } finally {
    await w.remove();
  }
});

for (const [clock, behind] of [["", 0], [" with the device's clock 3 minutes behind the server's", 3]])
  test(`after a cancelled request a typed request shows its card with the answers${clock}`, async ({ page, request }) => {
    const w = await handoffWidget(request);
    try {
      if (behind) await page.clock.install({ time: new Date(Date.now() - behind * 60_000) });
      const { panel, person } = await openChat(page, w.widget.id);
      await person.click();
      await panel.getByRole("button", { name: YES }).click();
      await expect(panel.locator(".ga-wait")).toBeVisible();
      if (behind) await expect(panel.locator(".ga-wait")).not.toContainText(" min");
      await panel.getByRole("button", { name: "Annulla la richiesta" }).click();
      await expect(panel.locator(".ga-wait")).toBeHidden();
      const input = panel.getByRole("textbox");
      await input.fill("Vorrei parlare con un operatore");
      await input.press("Enter");
      await expect(panel.locator(".ga-msg-assistant").last().getByRole("button", { name: YES })).toBeVisible();
    } finally {
      await w.remove();
    }
  });

test("asked again some minutes after a hand-back, the wait ends while no page is open: the next page shows the busy text and no card", async ({ page, request }) => {
  const w = await handoffWidget(request);
  try {
    const { panel, person } = await openChat(page, w.widget.id);
    await person.click();
    await panel.getByRole("button", { name: YES }).click();
    await expect(panel.locator(".ga-wait")).toBeVisible();
    const id = await w.conversation(page);
    // A person takes it and hands it back: the request stays in the team's queue (as 1.0.46 says), the visitor sees no wait
    // and may ask again.
    await w.admin("POST", `/conversations/${id}/assign`, { displayName: "Maria Rossi" });
    await expect(panel.locator(".ga-system").last()).toHaveText("Ti risponde Maria Rossi");
    await w.admin("POST", `/conversations/${id}/release`, { resolve: false });
    await expect(panel.locator(".ga-system").last()).toHaveText("Ora ti risponde di nuovo l'assistente virtuale. La tua richiesta resta in coda: un operatore può ancora risponderti qui.");
    await expect(panel.locator(".ga-wait")).toBeHidden();
    await expect(person).not.toHaveAttribute("aria-disabled", "true");
    // The request 11 minutes and the hand-back 10 minutes before the visitor asks again (as time passing would).
    await withTestDatabase((sql) => sql`UPDATE conversations SET handoff_at = handoff_at - interval '11 minutes', handoff_asked_at = handoff_asked_at - interval '11 minutes', handoff_released_at = handoff_released_at - interval '10 minutes' WHERE id = ${id}`);
    // In the Inbox it waits for the team since the hand-back.
    const staff = await page.context().newPage();
    await signIn(staff);
    const inboxOf = async () => {
      await staff.evaluate((hash) => (location.hash = hash), `#/inbox?tab=waiting&c=${id}`);
      await staff.reload();
      return staff.locator(".inbox-pane .top");
    };
    await expect(await inboxOf()).toContainText("waiting for 10 min");
    const input = panel.getByRole("textbox");
    await input.fill("Vorrei parlare con un operatore");
    await input.press("Enter");
    await panel.locator(".ga-msg-assistant").last().getByRole("group", { name: CARD }).getByRole("button", { name: YES }).click();
    await expect(panel.locator(".ga-wait")).toBeVisible();
    // Asked again: the Inbox counts the visitor's wait, from asking again, with its limit.
    await expect(await inboxOf()).toContainText(/waiting for 1 min · ends at .+ if nobody joins/);
    await expect(staff.locator('.inbox-item[aria-current="true"]')).toContainText("waiting for 1 min");
    await staff.close();
    // The visitor closes the page; the wait reaches its limit.
    const context = page.context();
    await page.close();
    await expireNow(id);
    await expect.poll(async () => (await w.admin("GET", `/conversations/${id}`)).handoffEnded, { timeout: 15_000 }).toBe("expired");
    // Later, another page of the site.
    const next = await context.newPage();
    const b = await openChat(next, w.widget.id);
    await expect(b.panel.locator(".ga-busy")).toHaveCount(1);
    await expect(b.panel.locator(".ga-propose")).toHaveCount(0);
    await expect(b.panel.locator(".ga-system", { hasText: SAID_YES })).toHaveCount(2);
  } finally {
    await w.remove();
  }
});
