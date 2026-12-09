/**
 * Console: API keys with full admin access and the other owner-only actions are left to owners (the
 * server refuses others with 403 owner_only), and error reasons added in 1.0.42 read as plain sentences, as do
 * the reasons an action test was not called (1.0.45). The console modules run on a small stand-in for the
 * browser's DOM, in English.
 */
import { beforeAll, describe, expect, it } from "vitest";

/** Just enough of a DOM element for the console's h() helper and the settings page. */
class El {
  tagName: string;
  children: (El | string)[] = [];
  attrs: Record<string, string> = {};
  dataset: Record<string, string> = {};
  style: Record<string, unknown> = { setProperty() {}, removeProperty() {} };
  classList = { add() {}, remove() {}, toggle() {}, contains: () => false };
  className = "";
  hidden = false;
  value = "";
  checked = false;
  disabled = false;
  isConnected = true;
  private own: string | null = null;
  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
  }
  get textContent(): string {
    return this.own ?? this.children.map((c) => (typeof c === "string" ? c : c.textContent)).join("");
  }
  set textContent(v: string) {
    this.own = String(v);
    this.children = [];
  }
  append(...c: (El | string)[]) {
    this.children.push(...c);
  }
  prepend(...c: (El | string)[]) {
    this.children.unshift(...c);
  }
  replaceChildren(...c: (El | string)[]) {
    this.children = c;
  }
  remove() {}
  setAttribute(k: string, v: string) {
    this.attrs[k] = String(v);
  }
  getAttribute(k: string) {
    return this.attrs[k] ?? null;
  }
  hasAttribute(k: string) {
    return k in this.attrs;
  }
  removeAttribute(k: string) {
    delete this.attrs[k];
  }
  /** The last listener added per event, so a test can submit a form. */
  listeners: Record<string, (e: unknown) => unknown> = {};
  addEventListener(type: string, fn: (e: unknown) => unknown) {
    this.listeners[type] = fn;
  }
  removeEventListener() {}
  dispatchEvent() {
    return true;
  }
  showModal() {}
  close() {}
  contains() {
    return false;
  }
  /** Tag names, classes (`.dlg-body`) and one inside another (`.top h2`): all the console code here asks for. */
  querySelector(sel: string) {
    return this.querySelectorAll(sel)[0] ?? null;
  }
  querySelectorAll(sel: string): El[] {
    const steps = sel.trim().split(/\s+/);
    if (!steps.every((s) => /^(\.[\w-]+|[a-z][a-z0-9]*)$/.test(s))) return [];
    const fits = (el: El, s: string) => (s.startsWith(".") ? el.className.split(/\s+/).includes(s.slice(1)) : el.tagName === s.toUpperCase());
    let found: El[] = [this];
    for (const s of steps) found = [...new Set(found.flatMap((el) => el.below().filter((c) => fits(c, s))))];
    return found;
  }
  /** Every element below this one. */
  below(): El[] {
    return this.children.flatMap((c) => (typeof c === "string" ? [] : [c, ...c.below()]));
  }
  focus() {}
  select() {}
  /** Every element below this one with this tag. */
  all(tag: string): El[] {
    return this.children.flatMap((c) => (typeof c === "string" ? [] : [...(c.tagName === tag.toUpperCase() ? [c] : []), ...c.all(tag)]));
  }
}

type Console = {
  actionTest: (x: { id: string; title: string }) => void;
  body: El;
  settings: (main: El) => Promise<void>;
  signedIn: () => Promise<void>;
  errorText: (err: unknown) => string;
  ApiError: new (status: number, body: unknown) => Error;
};
let ui: Console;
/** Who GET /me says is signed in: set per test. */
let role = "admin";
let signedInWith: { type: "user" | "api_key"; id: string } = { type: "user", id: "usr_1" };
/** What POST /actions/act_1/test answers: set per test. */
let actionResult: unknown = {};
const KEYS = [
  { id: "key_admin", name: "Helpdesk bridge", prefix: "ga_live_ab", scopes: ["admin"], access: ["public"], lastUsedAt: null, createdAt: "2026-12-01T10:00:00Z" },
  { id: "key_mcp", name: "Docs for AI tools", prefix: "ga_live_cd", scopes: ["mcp"], access: ["public"], lastUsedAt: null, createdAt: "2026-12-01T10:00:00Z" },
];

beforeAll(async () => {
  const g = globalThis as Record<string, unknown>;
  const storage = () => {
    const m = new Map<string, string>();
    return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) };
  };
  const doc = new El("html");
  const body = new El("body");
  g.HTMLElement = El;
  g.Event = class {};
  g.document = {
    documentElement: doc,
    body,
    head: new El("head"),
    visibilityState: "visible",
    createElement: (tag: string) => new El(tag),
    createElementNS: (_ns: string, tag: string) => new El(tag),
    getElementById: () => new El("div"),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
  };
  g.window = { addEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {} }) };
  g.localStorage = storage();
  g.sessionStorage = storage();
  g.location = { hash: "#/settings", pathname: "/admin/", search: "" };
  g.history = { replaceState() {} };
  Object.defineProperty(globalThis, "navigator", { value: { languages: ["en"], language: "en" }, configurable: true });
  (g.sessionStorage as { setItem: (k: string, v: string) => void }).setItem("m-ai-a-admin-key", "ga_cs_test");
  const answers: Record<string, () => unknown> = {
    "/v1/admin/me": () => ({ ...signedInWith, name: "Anna", role, permissions: ["config:read", "config:write", "keys:manage"], tenantId: "ten_1", brand: {} }),
    "/v1/admin/settings": () => ({ retentionDays: null, dailyTokenBudget: null, weeklyDigest: false, serverDefaults: {}, brand: {} }),
    "/v1/admin/keys": () => KEYS,
    "/v1/admin/actions/act_1/test": () => actionResult,
    "/v1/admin/settings/vendor": () => ({
      vendor: { legalName: null, address: null, privacyContact: null, securityContact: null, supportPeriodMonths: null, hostingProvider: null, hostingCountry: null },
      editable: true,
      hostingInEu: null,
      updatedAt: null,
      updatedBy: null,
      countries: [{ code: "IT", eu: true }],
    }),
  };
  g.fetch = async (url: string) => {
    const path = String(url).split("?")[0]!;
    const body = answers[path]?.() ?? {};
    return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
  };
  // @ts-expect-error plain browser module without types
  const settings = await import("../static/admin/views/settings.js");
  // @ts-expect-error plain browser module without types
  const auth = await import("../static/admin/lib/auth.js");
  // @ts-expect-error plain browser module without types
  const lib = await import("../static/admin/lib/ui.js");
  // @ts-expect-error plain browser module without types
  const playbooks = await import("../static/admin/views/playbooks.js");
  ui = { actionTest: playbooks.actionTest, body, settings: settings.settings, signedIn: auth.signedIn, errorText: lib.errorText, ApiError: lib.ApiError };
});

/** The API keys card of the settings page, for someone with this role (a console user unless `by` says otherwise). */
async function keysTable(as: string, by: typeof signedInWith = { type: "user", id: "usr_1" }) {
  role = as;
  signedInWith = by;
  await ui.signedIn();
  const main = new El("main");
  await ui.settings(main);
  const card = main.all("div").find((d) => d.all("h2").some((x) => x.textContent === "API keys"))!;
  const rows = card.all("tbody")[0]!.all("tr");
  const row = (name: string) => rows.find((r) => r.textContent.includes(name))!;
  return {
    buttons: (name: string) => row(name).all("button").map((b) => b.textContent),
    text: (name: string) => row(name).textContent,
    scopes: card.all("option").map((o) => o.value),
  };
}

describe("console: keys with full admin access", () => {
  it("are left to owners: an Admin cannot create, rename or revoke them", async () => {
    const t = await keysTable("admin");
    expect(t.scopes).toEqual(["mcp"]);
    expect(t.buttons("Helpdesk bridge")).toEqual([]);
    expect(t.text("Helpdesk bridge")).toContain("Only an Owner can change this key.");
    expect(t.buttons("Docs for AI tools")).toEqual(["Rename", "Revoke"]);
  });

  it("can be managed by an Owner", async () => {
    const t = await keysTable("owner");
    expect(t.scopes).toEqual(["mcp", "admin"]);
    expect(t.buttons("Helpdesk bridge")).toEqual(["Rename", "Revoke"]);
  });

  it("does not offer to revoke the key in use (the server refuses it)", async () => {
    const t = await keysTable("owner", { type: "api_key", id: "key_admin" });
    expect(t.buttons("Helpdesk bridge")).toEqual(["Rename"]);
    expect(t.text("Helpdesk bridge")).toContain("This is the key you are signed in with.");
    expect(t.buttons("Docs for AI tools")).toEqual(["Rename", "Revoke"]);
    expect(t.text("Docs for AI tools")).not.toContain("signed in with");
  });

  it("explains the server's refusal in plain words", () => {
    const err = new ui.ApiError(403, { error: { code: "forbidden", message: "only owners…", details: { role: "admin", reason: "owner_only" } } });
    expect(ui.errorText(err)).toBe("Only an Owner can manage keys with full admin access.");
    // Other refusals still name the role.
    expect(ui.errorText(new ui.ApiError(403, { error: { code: "forbidden", message: "no", details: { role: "agent" } } }))).toBe("Your role (Agent) does not allow this. Ask an administrator.");
  });
});

describe("console: owner-only actions", () => {
  /** The retention field of the settings page and the line under it, for someone with this role. */
  async function retentionField(as: string) {
    role = as;
    signedInWith = { type: "user", id: "usr_1" };
    await ui.signedIn();
    const main = new El("main");
    await ui.settings(main);
    const label = main.all("label").find((l) => l.all("input").some((i) => i.attrs.name === "retentionDays"))!;
    return { readOnly: "readonly" in label.all("input")[0]!.attrs, hint: label.all("span")[0]!.textContent };
  }

  it("shows the retention period read-only to an Admin, with the reason", async () => {
    expect(await retentionField("admin")).toEqual({ readOnly: true, hint: "Only an Owner can change how long conversations are kept." });
    const owner = await retentionField("owner");
    expect(owner.readOnly).toBe(false);
    expect(owner.hint).toContain("90–180 days is recommended.");
  });

  it("names the refused action in plain words", () => {
    const refused = (action?: string) => ui.errorText(new ui.ApiError(403, { error: { code: "forbidden", message: "only owners…", details: { role: "admin", reason: "owner_only", ...(action ? { action } : {}) } } }));
    expect(refused("settings.retention")).toBe("Only an Owner can change how long conversations are kept.");
    expect(refused("assistants.delete")).toBe("Only an Owner can delete an assistant.");
    expect(refused("widgets.delete")).toBe("Only an Owner can delete a widget.");
    expect(refused("keys.admin")).toBe("Only an Owner can manage keys with full admin access.");
    expect(refused("something.new")).toBe("Only an Owner can do this.");
    expect(ui.errorText(new ui.ApiError(403, { error: { code: "forbidden", message: "no", details: { role: "viewer", permission: "conversations:read" } } }))).toBe("Your role (Viewer) does not allow this. Ask an administrator.");
  });
});

describe("console: reasons added in 1.0.42", () => {
  const invalid = (detail: object) => ui.errorText(new ui.ApiError(400, { error: { code: "bad_request", message: "invalid body", details: [{ code: "custom", message: "x", ...detail }] } }));
  it("says what is wrong with a damaged logo, and with the waiting order", () => {
    expect(invalid({ path: "brand.logo", reason: "logo_invalid" })).toBe("A value: the image is damaged or incomplete.");
    expect(invalid({ path: "sort", reason: "sort_needs_waiting" })).toBe("The oldest-first order is only for requests that are waiting.");
  });
});

describe("console: an action test that was not called", () => {
  it("says why in words instead of HTTP 0", async () => {
    // Refused because the arguments move the site, with headers or without: the address has to change.
    const moved = "URL: write the site in the address. Only the path and the query may take values from the arguments.";
    const why: [string, string][] = [
      ["placeholder_in_host", moved],
      ["secret_origin_changed", moved],
      ["secret_unreadable", "Headers not readable: enter them again."],
    ];
    for (const [code, text] of why) {
      actionResult = { status: 0, isError: true, output: "Not called: …", durationMs: 0, code };
      ui.actionTest({ id: "act_1", title: "Ordine" });
      const form = (ui.body.children.at(-1) as El).all("form")[0]!;
      await form.listeners.submit!({ preventDefault() {}, currentTarget: form });
      expect(form.textContent, code).toContain(text);
      expect(form.textContent, code).not.toContain("HTTP 0");
    }
  });
});
