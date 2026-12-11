import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import AxeBuilder from "@axe-core/playwright";
import { expect, test as base } from "@playwright/test";

/** What e2e/start-server.mjs seeded: the admin key and the demo widget. */
export const seed = () => JSON.parse(readFileSync(join(import.meta.dirname, ".seed.json"), "utf8"));
const adminKey = () => seed().adminKey;

/**
 * Replaces a stored secret with one saved under another SECRET_KEY, as after restoring a backup on a
 * server with a key of its own. Writes to the test database that e2e/start-server.mjs created.
 */
export async function storeUnreadableSecret(table, column, id) {
  const server = join(import.meta.dirname, "..", "apps", "server");
  const postgres = (await import(pathToFileURL(createRequire(join(server, "package.json")).resolve("postgres")).href)).default;
  const { deriveKey, encrypt } = await import(pathToFileURL(join(server, "dist", "lib", "crypto.js")).href);
  const sql = postgres(process.env.E2E_DATABASE_URL ?? "postgres://postgres:postgres@localhost:5432/m_ai_a_e2e", { max: 1, onnotice: () => {} });
  try {
    const sealed = encrypt(deriveKey("another-server-key-only-for-e2e-0123456789", "widget-secret-encryption"), "saved elsewhere");
    await sql`UPDATE ${sql(table)} SET ${sql(column)} = ${sealed}, updated_at = now() WHERE id = ${id}`;
  } finally {
    await sql.end();
  }
}

/** Runs `fn` with a connection to the test database that e2e/start-server.mjs created (for state the API cannot set up). */
export async function withTestDatabase(fn) {
  const server = join(import.meta.dirname, "..", "apps", "server");
  const postgres = (await import(pathToFileURL(createRequire(join(server, "package.json")).resolve("postgres")).href)).default;
  const sql = postgres(process.env.E2E_DATABASE_URL ?? "postgres://postgres:postgres@localhost:5432/m_ai_a_e2e", { max: 1, onnotice: () => {} });
  try {
    return await fn(sql);
  } finally {
    await sql.end();
  }
}

/**
 * Clears the per-address limits of password sign-ins and code steps (auth/limits.ts PER_IP: 30 in 15 minutes). Every
 * sign-in of the run comes from one address, so a spec that signs in with a password starts each test with them unused;
 * the limits on each account are left as they are.
 */
export const clearSignInLimits = () =>
  withTestDatabase((sql) => sql`DELETE FROM rate_limits WHERE key LIKE 'auth:password:%' OR key LIKE 'auth:codes:%'`);

/**
 * A page that fails the test on any uncaught script error or console error, so a broken module
 * import or a runtime error in a page shows up even when the page still looks fine.
 */
const expectedErrors = new WeakMap();

/** Lets one console error that the test provokes on purpose through; every other one still fails it. */
export function allowConsoleError(page, pattern) {
  expectedErrors.set(page, [...(expectedErrors.get(page) ?? []), pattern]);
}

export const test = base.extend({
  page: async ({ page }, use) => {
    const errors = [];
    page.on("pageerror", (err) => errors.push(`pageerror: ${err.message}`));
    page.on("console", (msg) => msg.type() === "error" && errors.push(`console: ${msg.text()} ${msg.location().url}`));
    await use(page);
    const expected = expectedErrors.get(page) ?? [];
    expect(errors.filter((e) => !expected.some((re) => re.test(e))), "script errors in the console").toEqual([]);
  },
});
export { expect };

/**
 * The admin key form of the sign-in page, in any language: under "Other ways to sign in" when the page
 * also offers a password or single sign-on (it is opened here), otherwise the page itself.
 */
export async function adminKeyForm(page) {
  await expect(page.locator(".login .loading")).toHaveCount(0);
  const other = page.locator(".login details.other-ways");
  if ((await other.count()) && (await other.getAttribute("open")) === null) await other.locator("summary").click();
  return page.locator('.login form:has(input[placeholder="ga_admin_…"])');
}

/** Opens the console in English and signs in with the admin key the seed printed. */
export async function signIn(page, { lang = "en" } = {}) {
  await page.addInitScript((l) => {
    if (!localStorage.getItem("m-ai-a-admin-lang")) localStorage.setItem("m-ai-a-admin-lang", l);
  }, lang);
  await page.goto("/admin/");
  const form = await adminKeyForm(page);
  await form.locator("input").fill(adminKey());
  await form.locator('button[type="submit"]').click();
  await expect(title(page)).toBeVisible();
}

/**
 * Opens the console signed in as a new console user with this role: the user is invited with the admin
 * key, and a session is opened for them in the test database (as single sign-on would).
 */
export async function signInAs(page, role, { lang = "en" } = {}) {
  const email = `${role}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.com`;
  const res = await page.request.post("/v1/admin/users", { headers: { authorization: `Bearer ${adminKey()}` }, data: { email, name: `${role[0].toUpperCase()}${role.slice(1)} Example`, role } });
  expect(res.status(), await res.text()).toBe(201);
  const { id } = await res.json();
  const server = join(import.meta.dirname, "..", "apps", "server");
  const postgres = (await import(pathToFileURL(createRequire(join(server, "package.json")).resolve("postgres")).href)).default;
  const { createLoginCode, redeemLoginCode } = await import(pathToFileURL(join(server, "dist", "auth", "console.js")).href);
  const sql = postgres(process.env.E2E_DATABASE_URL ?? "postgres://postgres:postgres@localhost:5432/m_ai_a_e2e", { max: 1, onnotice: () => {} });
  let token;
  try {
    token = (await redeemLoginCode(sql, await createLoginCode(sql, id), 1, { ip: null, userAgent: "e2e" })).token;
  } finally {
    await sql.end();
  }
  await page.addInitScript(([l, t]) => {
    if (!localStorage.getItem("m-ai-a-admin-lang")) localStorage.setItem("m-ai-a-admin-lang", l);
    sessionStorage.setItem("m-ai-a-admin-key", t);
  }, [lang, token]);
  await page.goto("/admin/");
  await expect(title(page)).toBeVisible();
}

/** The heading of the page on screen (the next page is built off screen while it loads). */
export const title = (page) => page.locator("section.page:not(.pending) #page-title");

/** Opens a page from the menu and waits until its content has loaded. */
export async function openPage(page, view) {
  await page.locator(`.nav [data-view="${view}"]`).click();
  await expect(page).toHaveURL(new RegExp(`#/${view}`));
  await expect(page.locator("section.page:not(.pending) .loading")).toHaveCount(0);
  await expect(page.locator("section.page[aria-busy]")).toHaveCount(0);
}

/** Every page in the menu, as the signed-in key sees it. */
export const menuViews = (page) => page.locator(".nav [data-view]").evaluateAll((els) => els.map((el) => el.dataset.view));

/**
 * Accessibility check with axe-core (WCAG 2.1 A and AA rules). Fails on serious and critical
 * violations; `include` limits it to part of the page.
 */
export async function expectAccessible(page, { include } = {}) {
  let builder = new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]);
  if (include) builder = builder.include(include);
  const { violations } = await builder.analyze();
  const serious = violations
    .filter((v) => v.impact === "serious" || v.impact === "critical")
    .map((v) => `${v.id} (${v.impact}): ${v.help} — ${v.nodes.slice(0, 3).map((n) => n.target.join(" ") + " " + (n.any[0]?.message ?? "")).join(", ")}`);
  expect(serious, "accessibility violations").toEqual([]);
}

/**
 * Adds fixed boxes after the widget, as accessibility and cookie widgets do (on a tie, the later one is on top).
 * Returns the centre of each box.
 */
export async function addOverlays(page, boxes) {
  return page.evaluate((list) => {
    return list.map(({ z, ...pos }) => {
      const el = document.createElement("div");
      el.className = "test-overlay";
      Object.assign(el.style, { position: "fixed", zIndex: String(z), background: "rgba(200,0,0,.4)", ...pos });
      document.body.appendChild(el);
      const r = el.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    });
  }, boxes);
}

/** Whether the widget is the topmost element at that point (its Shadow DOM shows as the host). */
export const widgetOnTop = (page, { x, y }) => page.evaluate(([px, py]) => document.elementFromPoint(px, py)?.hasAttribute("data-m-ai-a") ?? false, [x, y]);

/**
 * A widget with texts in more than one language (1.0.43): Italian main texts and an English version, on an assistant
 * and a widget of their own, so the other tests keep the seeded ones as they are. `remove()` deletes both.
 */
export async function bilingualWidget(request) {
  const origin = `http://localhost:${process.env.E2E_PORT ?? 8788}`;
  const headers = { authorization: `Bearer ${seed().adminKey}` };
  // No model here, so answers are only quotes: a suggested question shows once the sources answer it (1.0.43).
  const src = await request.post("/v1/admin/sources", { headers, data: { name: "Carta d'identità", type: "manual" } });
  expect(src.status(), await src.text()).toBe(201);
  const source = await src.json();
  for (const [externalId, title, content] of [
    ["cie-it", "Come si rinnova la carta d'identità", "Per rinnovare la carta d'identità si prenota un appuntamento all'anagrafe, con una fototessera e la carta scaduta."],
    ["cie-en", "How do I renew my identity card", "To renew your identity card, book an appointment at the registry office and bring a photo and the expired card."],
  ]) {
    const put = await request.put(`/v1/admin/sources/${source.id}/documents`, { headers, data: { externalId, title, content } });
    expect(put.ok(), await put.text()).toBe(true);
  }
  const made = await request.post("/v1/admin/assistants", {
    headers,
    data: {
      name: "Assistente del Comune",
      greeting: "Buongiorno, come posso aiutarti?",
      suggestions: ["Come si rinnova la carta d'identità?"],
      mainLanguage: "it",
      sourceIds: [source.id],
      texts: { en: { name: "Town assistant", greeting: "Good morning, how can I help?", suggestions: ["How do I renew my identity card?"] } },
    },
  });
  expect(made.status(), await made.text()).toBe(201);
  const assistant = await made.json();
  // The background check of the suggested questions against the source.
  const ready = async () => (await (await request.get(`/v1/admin/assistants/${assistant.id}/suggestions`, { headers })).json()).lists.flatMap((l) => l.items.map((i) => i.quotesReady));
  await expect.poll(ready, { timeout: 20_000 }).toEqual([true, true]);
  const created = await request.post("/v1/admin/widgets", {
    headers,
    data: {
      name: "Languages test",
      assistantId: assistant.id,
      allowedOrigins: [origin],
      defaultLocale: "it",
      theme: { preset: "institutional", subtitle: "Servizi al cittadino" },
      texts: { en: { subtitle: "Services for residents" } },
    },
  });
  expect(created.status(), await created.text()).toBe(201);
  const { widget } = await created.json();
  return {
    widget,
    remove: async () => {
      await request.delete(`/v1/admin/widgets/${widget.id}`, { headers });
      await request.delete(`/v1/admin/assistants/${assistant.id}`, { headers });
      await request.delete(`/v1/admin/sources/${source.id}`, { headers });
    },
  };
}

/**
 * An assistant whose two suggested questions its manual source answers (no model here: a suggested question shows once
 * the sources answer it), `widget(request, theme, extra)` to make widgets of it on the demo page's origin, and
 * `remove(request)` (each test passes its own request: Playwright does not share beforeAll's).
 */
export async function answeringAssistant(request) {
  const origin = `http://localhost:${process.env.E2E_PORT ?? 8788}`;
  const headers = { authorization: `Bearer ${seed().adminKey}` };
  const src = await request.post("/v1/admin/sources", { headers, data: { name: "Registry office", type: "manual" } });
  expect(src.status(), await src.text()).toBe(201);
  const source = await src.json();
  for (const [externalId, title, content] of [
    ["card", "How do I renew my identity card", "To renew your identity card, book an appointment at the registry office and bring a photo and the expired card."],
    ["hours", "When is the registry office open", "The registry office is open from Monday to Friday, 9:00 to 12:30, and on Thursday afternoon."],
  ]) {
    const put = await request.put(`/v1/admin/sources/${source.id}/documents`, { headers, data: { externalId, title, content } });
    expect(put.ok(), await put.text()).toBe(true);
  }
  const made = await request.post("/v1/admin/assistants", {
    headers,
    data: { name: "Town assistant", suggestions: ["How do I renew my identity card?", "When is the registry office open?"], mainLanguage: "en", sourceIds: [source.id] },
  });
  expect(made.status(), await made.text()).toBe(201);
  const assistant = await made.json();
  const ready = async () => (await (await request.get(`/v1/admin/assistants/${assistant.id}/suggestions`, { headers })).json()).lists.flatMap((l) => l.items.map((i) => i.quotesReady));
  await expect.poll(ready, { timeout: 20_000 }).toEqual([true, true]);
  const widgets = [];
  return {
    widget: async (request, theme, extra = {}) => {
      const created = await request.post("/v1/admin/widgets", { headers, data: { name: "Button test", assistantId: assistant.id, allowedOrigins: [origin], defaultLocale: "en", theme, ...extra } });
      expect(created.status(), await created.text()).toBe(201);
      const { widget } = await created.json();
      widgets.push(widget.id);
      return widget;
    },
    remove: async (request) => {
      for (const id of widgets) await request.delete(`/v1/admin/widgets/${id}`, { headers });
      await request.delete(`/v1/admin/assistants/${assistant.id}`, { headers });
      await request.delete(`/v1/admin/sources/${source.id}`, { headers });
    },
  };
}

/**
 * A still and a moving picture for a widget's button, served at https://images.example.test/ (the demo page allows
 * images from https sites): `still.svg`, and `moving.svg`, animated. Returns the addresses the page requested.
 */
export async function buttonPictures(page) {
  const face = (extra) =>
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96"><rect width="96" height="96" fill="#dbe7f5"/><circle cx="48" cy="38" r="17" fill="#3d5a80"/><path d="M14 96c4-22 18-32 34-32s30 10 34 32z" fill="#3d5a80"/>${extra}</svg>`;
  const requested = [];
  await page.route("https://images.example.test/**", (route) => {
    requested.push(route.request().url());
    const moving = route.request().url().endsWith("/moving.svg");
    const body = face(moving ? '<circle cx="76" cy="20" r="9" fill="#e07a5f"><animate attributeName="r" values="9;4;9" dur="1s" repeatCount="3"/></circle>' : "");
    return route.fulfill({ status: 200, contentType: "image/svg+xml", body });
  });
  return { still: "https://images.example.test/still.svg", moving: "https://images.example.test/moving.svg", requested };
}

/**
 * Opens the demo page with `widgetId` and the page's time stopped: the widget's timers then run only with
 * page.clock.runFor (page.clock.resume lets time flow again). Returns once the button shows.
 */
export async function openPaused(page, widgetId) {
  await page.clock.install();
  await page.clock.pauseAt(Date.now() + 1000);
  await page.goto(`/demo?widget=${widgetId}`);
  await expect
    .poll(async () => {
      if (await page.locator(".ga-launcher").isVisible()) return true;
      await page.clock.runFor(20);
      return false;
    })
    .toBe(true);
}
