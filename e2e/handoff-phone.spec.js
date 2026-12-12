import { expect, expectAccessible, test, withTestDatabase } from "./helpers.js";
import { handoffWidget, openChat } from "./handoff-widget.js";

// The card before a request for a person, the wait and its end at the limit on a phone (1.0.47), in Italian.

/** Nothing in the chat is wider than the screen, and each of these is fully on it. */
async function fits(page, panel, locators) {
  expect(await panel.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
  const width = page.viewportSize().width;
  for (const l of locators) {
    const box = await l.boundingBox();
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width + 0.5);
  }
}

test("on a phone: the card, the wait with cancel, and the busy text with the office's contacts at the limit", async ({ page, request }) => {
  const w = await handoffWidget(request);
  try {
    const { panel, person } = await openChat(page, w.widget.id);
    await person.tap();
    const card = panel.getByRole("group", { name: "Vuoi parlare con un operatore?" });
    await expect(card).toBeVisible();
    const yes = card.getByRole("button", { name: "Sì, parla con un operatore" });
    const no = card.getByRole("button", { name: "No, continua con l'assistente" });
    await fits(page, panel, [card, yes, no]);
    // Easy to tap: each answer is at least 40 px high.
    for (const b of [yes, no]) expect((await b.boundingBox()).height).toBeGreaterThanOrEqual(40);
    await expectAccessible(page);
    await yes.tap();
    // Asked after a tap: no keyboard opens over the conversation.
    await expect(panel.getByRole("textbox")).not.toBeFocused();
    const strip = panel.locator(".ga-wait");
    await expect(strip).toContainText("In attesa di un operatore");
    const cancel = strip.getByRole("button", { name: "Annulla la richiesta" });
    await fits(page, panel, [strip, cancel]);
    expect((await cancel.boundingBox()).height).toBeGreaterThanOrEqual(32);

    const id = await w.conversation(page);
    await withTestDatabase((sql) => sql`UPDATE handoff_waits SET expires_at = now() - interval '1 second' WHERE conversation_id = ${id}`);
    const busy = panel.locator(".ga-busy");
    await expect(busy).toHaveCount(1, { timeout: 15_000 });
    await expect(strip).toBeHidden();
    const links = busy.locator("a");
    await expect(links).toHaveCount(3);
    await fits(page, panel, [busy, links.nth(0), links.nth(1), links.nth(2)]);
    await expect(links.nth(1)).toHaveAttribute("href", "tel:+390612345678");
    await expect(person).not.toHaveAttribute("aria-disabled", "true");
    await expectAccessible(page);
  } finally {
    await w.remove();
  }
});
