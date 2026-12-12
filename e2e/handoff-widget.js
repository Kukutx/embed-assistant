import { expect, seed } from "./helpers.js";

/**
 * An Italian assistant and widget of their own with a person on call (1.0.47): by default the card before a request,
 * a 3-minute limit and the office's contacts (page, phone, e-mail); `handoff` changes these. The other tests keep the
 * seeded ones as they are. `admin(method, path, body)` calls the admin API; `remove()` deletes both.
 */
export async function handoffWidget(request, handoff = {}) {
  const origin = `http://localhost:${process.env.E2E_PORT ?? 8788}`;
  const headers = { authorization: `Bearer ${seed().adminKey}` };
  const admin = async (method, path, data) => {
    const res = await request.fetch(`/v1/admin${path}`, { method, headers, ...(data === undefined ? {} : { data }) });
    expect(res.ok(), `${method} ${path}: ${await res.text()}`).toBe(true);
    return res.status() === 204 ? null : res.json();
  };
  const assistant = await admin("POST", "/assistants", {
    name: `Ufficio relazioni con il pubblico ${Date.now()}`,
    greeting: "Buongiorno, come posso aiutarti?",
    mainLanguage: "it",
    handoff: {
      enabled: true,
      message: "Ho inoltrato la tua richiesta all'ufficio.",
      url: "https://www.comune.example.it/contatti",
      label: null,
      phone: "+39 06 1234 5678",
      email: "urp@comune.example.it",
      ...handoff,
    },
  });
  const { widget } = await admin("POST", "/widgets", { name: "Handoff test", assistantId: assistant.id, allowedOrigins: [origin], defaultLocale: "it" });
  return {
    assistant,
    widget,
    admin,
    /** The conversation the page's widget keeps. */
    conversation: (page) => page.evaluate((w) => localStorage.getItem(`m-ai-a:${w}:conversation`), widget.id),
    remove: async () => {
      await request.delete(`/v1/admin/widgets/${widget.id}`, { headers });
      await request.delete(`/v1/admin/assistants/${assistant.id}`, { headers });
    },
  };
}

/** Opens the demo page (unless `goto` is false: the page is there already) in Italian and the chat; its panel and person button. */
export async function openChat(page, widgetId, { goto = true } = {}) {
  if (goto) await page.goto(`/demo?widget=${widgetId}&locale=it`);
  await page.getByRole("button", { name: "Assistente virtuale" }).click();
  const panel = page.locator(".ga-panel");
  await expect(panel).toHaveClass(/ga-open/);
  // Its name says whether a person was asked for already.
  const person = panel.locator('button[aria-label="Parla con un operatore"], button[aria-label="Richiesta inviata"]');
  await expect(person).toBeVisible();
  return { panel, person };
}
