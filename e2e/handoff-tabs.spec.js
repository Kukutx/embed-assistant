import { allowConsoleError, expect, test } from "./helpers.js";
import { handoffWidget, openChat } from "./handoff-widget.js";

// The offer of a person open in two tabs of one browser on one conversation (1.0.47): what one tab answers, the other
// shows too, and a request that fails in one tab while the visitor already waits through the other asks for nothing more.

const CARD = "Vuoi parlare con un operatore?";
const YES = "Sì, parla con un operatore";
const SAID_YES = "Hai chiesto di parlare con un operatore.";

/** Tab A asks for a person in words and gets the card; tab B opens the same conversation with the card open. */
async function twoTabs(page, w) {
  const { panel: a } = await openChat(page, w.widget.id);
  const input = a.getByRole("textbox");
  await input.fill("Vorrei parlare con un operatore");
  await input.press("Enter");
  await expect(a.getByRole("group", { name: CARD })).toBeVisible();
  const other = await page.context().newPage();
  const { panel: b } = await openChat(other, w.widget.id);
  await expect(b.getByRole("group", { name: CARD })).toBeVisible();
  return { a, b, other };
}
/** The line the card left in the conversation. */
const answered = (panel) => panel.locator(".ga-msg-assistant .ga-system");

test("«Sì» in one tab: the other tab, whose card closed as the wait began, shows the same answer without a reload", async ({ page, request }) => {
  const w = await handoffWidget(request);
  try {
    const { a, b } = await twoTabs(page, w);
    await a.getByRole("group", { name: CARD }).getByRole("button", { name: YES }).click();
    await expect(a.locator(".ga-wait")).toBeVisible();
    await expect(b.locator(".ga-wait")).toBeVisible();
    await expect(b.getByRole("group", { name: CARD })).toHaveCount(0);
    await expect(answered(a)).toHaveText([SAID_YES]);
    await expect(answered(b)).toHaveText([SAID_YES]);
  } finally {
    await w.remove();
  }
});

test("«Sì» fails in one tab after the other tab's «Sì» was taken: it waits as the other asked, with no failure to retry", async ({ page, request }) => {
  const w = await handoffWidget(request);
  try {
    const { a, b } = await twoTabs(page, w);
    allowConsoleError(page, /status of 500 .*\/handoff/);
    // Tab A's request only: held, then failing (tab B's goes to the server).
    let failed = false;
    await page.route("**/v1/conversations/*/handoff", async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      await new Promise((r) => setTimeout(r, 2500));
      await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: { code: "internal", message: "no" } }) });
      failed = true;
    });
    await a.getByRole("group", { name: CARD }).getByRole("button", { name: YES }).click();
    await b.getByRole("group", { name: CARD }).getByRole("button", { name: YES }).click();
    await expect(b.locator(".ga-wait")).toBeVisible();
    await expect(a.locator(".ga-wait")).toBeVisible();
    await expect.poll(() => failed).toBe(true);
    await page.waitForTimeout(500);
    await expect(a.locator(".ga-banner")).toHaveCount(0);
    await expect(a.locator(".ga-wait")).toBeVisible();
    await expect(a.locator('button[aria-label="Richiesta inviata"]')).toBeVisible();
    await expect(answered(a)).toHaveText([SAID_YES]);
    await expect(answered(b)).toHaveText([SAID_YES]);
  } finally {
    await w.remove();
  }
});
