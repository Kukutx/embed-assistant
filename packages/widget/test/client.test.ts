// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client, IDENTIFY_GRACE_MS } from "../src/client.js";

/** A Storage in memory: under Node, the test window has no usable localStorage / sessionStorage of its own. */
class MemoryStorage implements Storage {
  private items = new Map<string, string>();
  get length() {
    return this.items.size;
  }
  key(i: number) {
    return [...this.items.keys()][i] ?? null;
  }
  getItem(k: string) {
    return this.items.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    this.items.set(k, String(v));
  }
  removeItem(k: string) {
    this.items.delete(k);
  }
  clear() {
    this.items.clear();
  }
}

beforeEach(() => {
  vi.stubGlobal("localStorage", new MemoryStorage());
  vi.stubGlobal("sessionStorage", new MemoryStorage());
});

const KEY = (name: string) => `embed-assistant:wgt_1:${name}`;
const configWith = (features: object) =>
  vi.fn(async () => new Response(JSON.stringify({ widgetId: "wgt_1", theme: {}, features }), { status: 200, headers: { "content-type": "application/json" } }));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("client storage", () => {
  it("keeps state in localStorage by default", () => {
    const c = new Client("https://a.example", "wgt_1", "it");
    c.set("conversation", "conv_1");
    expect(window.localStorage.getItem(KEY("conversation"))).toBe("conv_1");
  });

  it("session: sessionStorage only, and what the widget left in localStorage is deleted", () => {
    window.localStorage.setItem(KEY("conversation"), "conv_previous_visitor");
    window.localStorage.setItem(KEY("anon"), "a".repeat(24));
    window.localStorage.setItem("embed-assistant:wgt_2:conversation", "other widget");
    const c = new Client("https://a.example", "wgt_1", "it", "session");
    expect(c.get("conversation")).toBeNull();
    c.set("conversation", "conv_1");
    expect(window.sessionStorage.getItem(KEY("conversation"))).toBe("conv_1");
    expect(window.localStorage.getItem(KEY("conversation"))).toBeNull();
    expect(window.localStorage.getItem(KEY("anon"))).toBeNull();
    expect(window.localStorage.getItem("embed-assistant:wgt_2:conversation")).toBe("other widget");
  });

  it("session: the marks of page tools started stay in localStorage (short-lived ids, see the controller)", () => {
    window.localStorage.setItem(KEY("mark:run_1:c1"), `r,${Date.now()}`);
    window.localStorage.setItem(KEY("conversation"), "conv_previous_visitor");
    const c = new Client("https://a.example", "wgt_1", "it", "session");
    expect(window.localStorage.getItem(KEY("mark:run_1:c1"))).not.toBeNull();
    expect(window.localStorage.getItem(KEY("conversation"))).toBeNull();
    c.set("mark:run_1:c2", "r,1", "local");
    expect(c.get("mark:run_1:c2", "local")).toBe("r,1");
    expect(window.sessionStorage.getItem(KEY("mark:run_1:c2"))).toBeNull();
  });

  it("records with a time are swept once older than asked, in both storages", () => {
    const old = Date.now() - 2 * 3600_000;
    window.localStorage.setItem(KEY("mark:run_1"), `3,${old}`);
    window.sessionStorage.setItem(KEY("mark:run_1"), `3,${old}`);
    window.localStorage.setItem(KEY("mark:run_1:c0"), "r"); // no time: dropped too
    window.localStorage.setItem(KEY("mark:run_2:c1"), `r,${Date.now()}`);
    window.localStorage.setItem(KEY("conversation"), "conv_1");
    new Client("https://a.example", "wgt_1", "it").sweep("mark:", 3600_000);
    expect(window.localStorage.getItem(KEY("mark:run_1"))).toBeNull();
    expect(window.sessionStorage.getItem(KEY("mark:run_1"))).toBeNull();
    expect(window.localStorage.getItem(KEY("mark:run_1:c0"))).toBeNull();
    expect(window.localStorage.getItem(KEY("mark:run_2:c1"))).not.toBeNull();
    expect(window.localStorage.getItem(KEY("conversation"))).toBe("conv_1");
  });

  it("follows the widget setting once the config is loaded, unless the page chose", async () => {
    window.localStorage.setItem(KEY("conversation"), "conv_previous_visitor");
    vi.stubGlobal("fetch", configWith({ storage: "session" }));
    const c = new Client("https://a.example", "wgt_1", "it");
    await c.config();
    expect(c.get("conversation")).toBeNull();
    c.set("conversation", "conv_1");
    expect(window.sessionStorage.getItem(KEY("conversation"))).toBe("conv_1");
    expect(c.setStorage("session")).toBe(false); // no change, nothing to read again

    const pinned = new Client("https://a.example", "wgt_1", "it", "local");
    await pinned.config();
    pinned.set("conversation", "conv_2");
    expect(window.localStorage.getItem(KEY("conversation"))).toBe("conv_2");
  });

  it("does not fail when storage is blocked", () => {
    for (const name of ["localStorage", "sessionStorage"]) {
      Object.defineProperty(window, name, {
        configurable: true,
        get: () => {
          throw new DOMException("blocked", "SecurityError");
        },
      });
    }
    const c = new Client("https://a.example", "wgt_1", "it", "session");
    expect(() => c.set("conversation", "conv_1")).not.toThrow();
    expect(c.get("conversation")).toBeNull();
  });
});

describe("client access", () => {
  const session = (kind: string) => ({ token: "tok", expiresAt: new Date(Date.now() + 3600_000).toISOString(), subject: { id: "s", kind, name: null } });
  /** Config for signed-in users only; sessions answered as the server would. */
  function signedInOnly() {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      if (path.endsWith("/config")) return new Response(JSON.stringify({ widgetId: "wgt_1", theme: {}, features: {}, access: "signed-in" }), { status: 200 });
      const body = JSON.parse(String(init?.body ?? "{}")) as { userToken?: string };
      if (path === "/v1/sessions" && body.userToken) return new Response(JSON.stringify(session("user")), { status: 201 });
      return new Response(JSON.stringify({ error: { code: "sign_in_required", message: "sign in" } }), { status: 403 });
    });
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }
  const paths = (f: ReturnType<typeof signedInOnly>) => f.mock.calls.map(([u]) => new URL(String(u)).pathname);

  it("signed-in users only: never asks for an anonymous session, nor reuses a stored one", async () => {
    window.localStorage.setItem(KEY("session"), JSON.stringify(session("anonymous")));
    const f = signedInOnly();
    const c = new Client("https://a.example", "wgt_1", "it");
    await c.config();
    expect(c.signInOnly).toBe(true);
    expect(window.localStorage.getItem(KEY("session"))).toBeNull();
    expect(await c.canStart()).toBe(false);
    await expect(c.createConversation()).rejects.toMatchObject({ code: "sign_in_required" });
    // A page whose user is signed out (the provider returns null) is not anonymous either.
    c.setTokenProvider(() => null);
    expect(await c.canStart()).toBe(false);
    expect(paths(f)).toEqual(["/v1/widgets/wgt_1/config"]);

    c.setTokenProvider(() => "user-token");
    expect(await c.canStart()).toBe(true);
    expect(c.subjectKind).toBe("user");
    expect(JSON.parse(String(f.mock.calls.at(-1)![1]!.body))).toMatchObject({ widgetId: "wgt_1", userToken: "user-token" });
    expect(JSON.parse(String(f.mock.calls.at(-1)![1]!.body))).not.toHaveProperty("anonymousId");
  });

  it("learns the mode from a refusal when its config is older than the change", async () => {
    const f = signedInOnly();
    const c = new Client("https://a.example", "wgt_1", "it");
    await expect(c.createConversation()).rejects.toMatchObject({ status: 403, code: "sign_in_required" });
    expect(c.signInOnly).toBe(true);
    const asked = f.mock.calls.length;
    expect(await c.canStart()).toBe(false);
    expect(f.mock.calls.length).toBe(asked);
  });
});

describe("client streams", () => {
  const session = { token: "tok", expiresAt: new Date(Date.now() + 3600_000).toISOString(), subject: { id: "s", kind: "anonymous", name: null } };
  const refused = () => new Response(JSON.stringify({ error: { code: "sign_in_required", message: "sign in" } }), { status: 403, headers: { "content-type": "application/json" } });
  const calls = (f: ReturnType<typeof vi.fn>, part: string) => f.mock.calls.filter(([u]) => String(u).includes(part)).length;

  it("a stream refused because the visitor must sign in says so at once, without retrying", async () => {
    const fetchMock = vi.fn(async (url: string) => (new URL(url).pathname === "/v1/sessions" ? new Response(JSON.stringify(session), { status: 200 }) : refused()));
    vi.stubGlobal("fetch", fetchMock);
    for (const follow of [false, true]) {
      const c = new Client("https://a.example", "wgt_1", "it");
      const told = vi.fn();
      c.onSignInRequired = told;
      const signal = new AbortController().signal;
      const stream = follow ? c.followConversation("conv_1", () => {}, signal) : c.streamRun("run_1", () => {}, signal);
      await expect(stream).rejects.toMatchObject({ status: 403, code: "sign_in_required" });
      expect(told).toHaveBeenCalledOnce();
      expect(c.signInOnly).toBe(true);
    }
    expect(calls(fetchMock, "/events")).toBe(2);
  });

  it("a reconnect whose new session is refused ends on the sign-in error", async () => {
    let sessions = 0;
    const fetchMock = vi.fn(async (url: string) => {
      if (new URL(url).pathname === "/v1/sessions") return sessions++ ? refused() : new Response(JSON.stringify(session), { status: 200 });
      return new Response(JSON.stringify({ error: { code: "unauthorized", message: "expired" } }), { status: 401 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const c = new Client("https://a.example", "wgt_1", "it");
    const told = vi.fn();
    c.onSignInRequired = told;
    await expect(c.streamRun("run_1", () => {}, new AbortController().signal)).rejects.toMatchObject({ code: "sign_in_required" });
    expect(told).toHaveBeenCalledOnce();
    expect(calls(fetchMock, "/events")).toBe(1);
  });

  it("a stop during the wait before reconnecting ends the stream at once", async () => {
    const session = { token: "tok", expiresAt: new Date(Date.now() + 3600_000).toISOString(), subject: { id: "s", kind: "anonymous", name: null } };
    const fetchMock = vi.fn(async (url: string) =>
      new URL(url).pathname === "/v1/sessions" ? new Response(JSON.stringify(session), { status: 200 }) : new Response("down", { status: 503 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const c = new Client("https://a.example", "wgt_1", "it");
    const abort = new AbortController();
    const started = Date.now();
    const streaming = c.streamRun("run_1", () => {}, abort.signal);
    await vi.waitFor(() => expect(fetchMock.mock.calls.some(([u]) => String(u).includes("/events"))).toBe(true));
    abort.abort(); // the next attempt would come after 800 ms
    await streaming;
    expect(Date.now() - started).toBeLessThan(500);
  });
});

describe("a user token the server refuses", () => {
  const userSession = { token: "tok", expiresAt: new Date(Date.now() + 3600_000).toISOString(), subject: { id: "u", kind: "user", name: null } };
  const anonSession = { ...userSession, subject: { id: "a", kind: "anonymous", name: null } };
  const err = (status: number, code: string, reason?: string) =>
    new Response(JSON.stringify({ error: { code, message: "refused", ...(reason ? { details: { reason } } : {}) } }), { status });
  function server(onSession: (body: { userToken?: string }) => Response, access = "signed-in") {
    const f = vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      if (path.endsWith("/config")) return new Response(JSON.stringify({ widgetId: "wgt_1", theme: {}, features: {}, access }), { status: 200 });
      if (path === "/v1/sessions") return onSession(JSON.parse(String(init?.body ?? "{}")) as { userToken?: string });
      return new Response("{}", { status: 404 });
    });
    vi.stubGlobal("fetch", f);
    return f;
  }

  it("signed-in users only: the sign-in screen, and the site's developer is told why", async () => {
    for (const [reason, says] of [
      ["token_expired", "expired"],
      ["token_invalid", "identity secret"],
      ["token_lifetime", "too far ahead"],
    ] as const) {
      server(() => err(403, "sign_in_required", reason));
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const c = new Client("https://a.example", "wgt_1", "it");
      c.setTokenProvider(() => "bad-token");
      const told = vi.fn();
      c.onSignInRequired = told;
      await c.config();
      expect(await c.canStart()).toBe(false);
      expect(told).toHaveBeenCalled();
      expect(String(warn.mock.calls[0]![0])).toContain(says);
      warn.mockRestore();
    }
  });

  it("servers before 1.0.42 answer 401: the same sign-in screen on widgets for signed-in users", async () => {
    server(() => err(401, "unauthorized"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const c = new Client("https://a.example", "wgt_1", "it");
    c.setTokenProvider(() => "bad-token");
    const told = vi.fn();
    c.onSignInRequired = told;
    await c.config();
    await expect(c.createConversation()).rejects.toMatchObject({ code: "sign_in_required" });
    expect(told).toHaveBeenCalled();
    expect(warn).toHaveBeenCalledOnce();
  });

  it("open widgets: the visitor goes on anonymously", async () => {
    const f = server((b) => (b.userToken ? err(401, "unauthorized", "token_expired") : new Response(JSON.stringify(anonSession), { status: 201 })), "anyone");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const c = new Client("https://a.example", "wgt_1", "it");
    c.setTokenProvider(() => "old-token");
    await c.config();
    expect(await c.canStart()).toBe(true);
    expect(c.subjectKind).toBe("anonymous");
    expect(String(warn.mock.calls[0]![0])).toContain("expired");
    const bodies = f.mock.calls.filter(([u]) => String(u).endsWith("/v1/sessions")).map(([, i]) => JSON.parse(String(i!.body)) as Record<string, unknown>);
    expect(bodies.map((b) => [!!b.userToken, !!b.anonymousId])).toEqual([
      [true, false],
      [false, true],
    ]);
  });

});

describe("one browser, several people (shared computers)", () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
  afterEach(() => vi.useRealTimers());
  const session = (kind: string, id: string) =>
    new Response(JSON.stringify({ token: "tok", expiresAt: new Date(Date.now() + 3600_000).toISOString(), subject: { id, kind, name: null } }), { status: 201 });
  /** The server: the user token "bad" or one ending in ".expired" is refused (401); another token signs in that user; none is anonymous. */
  function server() {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const f = vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      if (path.endsWith("/config")) return new Response(JSON.stringify({ widgetId: "wgt_1", theme: {}, features: {}, access: "anyone" }), { status: 200 });
      if (path !== "/v1/sessions") return new Response("{}", { status: 404 });
      const b = JSON.parse(String(init!.body)) as { userToken?: string; anonymousId?: string };
      if (b.userToken === "bad" || b.userToken?.endsWith(".expired")) return new Response(JSON.stringify({ error: { code: "unauthorized", message: "invalid user token" } }), { status: 401 });
      return b.userToken ? session("user", `user:${b.userToken}`) : session("anonymous", `anon:${b.anonymousId}`);
    });
    vi.stubGlobal("fetch", f);
  }
  /** A page of the site: `token` for identify() (null: a function that returns null; undefined: no identify()), then a session. */
  async function page(token?: string | null) {
    const c = new Client("https://a.example", "wgt_1", "it");
    if (token !== undefined) c.setTokenProvider(() => token);
    await c.config();
    const started = c.canStart();
    await vi.advanceTimersByTimeAsync(IDENTIFY_GRACE_MS); // a page without identify() may wait for it
    await started;
    return c;
  }
  /** An expired user token of the site for `sub` (refused by the server). */
  const expired = (sub: string, iat = 1) => `eyJhbGciOiJIUzI1NiJ9.${btoa(JSON.stringify({ sub, iat })).replace(/=+$/, "")}.expired`;
  const sessions = () => (fetch as ReturnType<typeof vi.fn>).mock.calls.filter(([u]) => String(u).endsWith("/v1/sessions")).map(([, i]) => JSON.parse(String((i as RequestInit).body)) as Record<string, string>);
  /** What a visitor leaves in the browser: a conversation, an open request for a person, its notices, the language chosen. */
  const work = (c: Client, conv: string) => {
    c.set("conversation", conv);
    c.set("handoff", JSON.stringify({ c: conv, t: Date.now() }));
    c.set("notices", JSON.stringify({ [conv]: [{ a: null, t: "Maria joined the conversation" }] }));
    c.set("lang", "en");
  };
  const kept = () => Object.fromEntries(["conversation", "handoff", "notices", "lang"].map((k) => [k, localStorage.getItem(KEY(k))]));
  const nothing = { conversation: null, handoff: null, notices: null, lang: null };

  it("refused, then another person signs in and out: the next anonymous visitor gets nothing of either", async () => {
    server();
    const refused = await page("bad"); // goes on anonymously
    work(refused, "conv_a");
    const anon = localStorage.getItem(KEY("anon"));
    const signedIn = await page("maria");
    expect(kept()).toEqual(nothing);
    expect(localStorage.getItem(KEY("anon"))).toBeNull();
    work(signedIn, "conv_b");
    expect(signedIn.setTokenProvider(null)).toBe(true); // signs out: the screen is cleared
    expect(kept()).toEqual(nothing);
    await page();
    expect(localStorage.getItem(KEY("anon"))).not.toBe(anon);
  });

  it("a page that identifies nobody after a refused or a signed-in visitor (left without signing out) continues nothing of theirs", async () => {
    server();
    for (const token of ["bad", "maria"]) {
      localStorage.clear();
      work(await page(token), "conv_1");
      const anon = localStorage.getItem(KEY("anon"));
      await page();
      expect(kept()).toEqual(nothing);
      expect(localStorage.getItem(KEY("anon"))).not.toBe(anon ?? "");
    }
  });

  it("the same user, identified a moment after the page loaded, keeps everything; another user gets none of it", async () => {
    server();
    work(await page("maria"), "conv_1");
    const next = new Client("https://a.example", "wgt_1", "it");
    await next.config();
    expect(next.awaitsIdentity).toBe(true); // what is kept is a signed-in user's: wait for identify()
    expect(next.setTokenProvider(() => "maria")).toBe(false); // nothing to clear on screen
    expect(next.awaitsIdentity).toBe(false);
    await next.canStart();
    expect(kept()).toEqual({ conversation: "conv_1", handoff: expect.any(String), notices: expect.any(String), lang: "en" });
    await page("luca");
    expect(kept()).toEqual(nothing);
  });

  it("two people refused one after the other: each goes on apart; the same person keeps theirs", async () => {
    server();
    for (const [first, again, second] of [
      [expired("anna"), expired("anna", 2), expired("bruno")],
      ["bad", "bad", "worse.expired"], // not readable: told apart by the token itself
    ]) {
      localStorage.clear();
      work(await page(first), "conv_a");
      const anon = localStorage.getItem(KEY("anon"));
      await page(again); // the next page, the same person
      expect(kept()).toEqual({ conversation: "conv_a", handoff: expect.any(String), notices: expect.any(String), lang: "en" });
      expect(localStorage.getItem(KEY("anon"))).toBe(anon);
      await page(second);
      expect(kept()).toEqual(nothing);
      expect(localStorage.getItem(KEY("anon"))).not.toBe(anon);
      expect(sessions().at(-1)!.anonymousId).toBe(localStorage.getItem(KEY("anon")));
    }
  });

  it("signed out in one tab while another stays signed in: what that tab still writes is not the next visitor's", async () => {
    server();
    const tab1 = await page("maria");
    const tab2 = await page("maria");
    tab1.setTokenProvider(null);
    work(tab2, "conv_b");
    const next = new Client("https://a.example", "wgt_1", "it");
    await next.config();
    expect(next.awaitsIdentity).toBe(false); // signed out: nobody's state to wait for
    await page();
    expect(kept()).toEqual(nothing);
  });

  it("signed out in one tab, then another user signs in there: what the other tab still writes is not theirs", async () => {
    server();
    const tab1 = await page("maria");
    const tab2 = await page("maria");
    tab1.setTokenProvider(null);
    tab1.setTokenProvider(() => "luca");
    await tab1.canStart();
    work(tab2, "conv_b");
    await page("luca");
    expect(kept()).toEqual(nothing);
  });

  /** Holds the session requests sent from now on; the returned function lets them all go. */
  function hold() {
    const f = fetch as ReturnType<typeof vi.fn>;
    const answer = f.getMockImplementation()!;
    let go!: () => void;
    const gate = new Promise<void>((r) => (go = r));
    f.mockImplementation(async (url: string, init?: RequestInit) => {
      if (String(url).endsWith("/v1/sessions")) await gate;
      return answer(url, init);
    });
    return go;
  }
  const flush = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };
  const who = () => localStorage.getItem(KEY("who")) ?? "";

  it("identify(null) while the signed-in user's session is being asked for: the page goes on anonymously", async () => {
    server();
    const c = new Client("https://a.example", "wgt_1", "it");
    c.setTokenProvider(() => "maria");
    await c.config();
    const go = hold();
    const started = c.canStart();
    await flush();
    expect(sessions()).toEqual([expect.objectContaining({ userToken: "maria" })]);
    c.setTokenProvider(null);
    go();
    await started;
    expect(c.subjectKind).toBe("anonymous");
    expect(who()).toMatch(/^a/);
    expect(JSON.parse(localStorage.getItem(KEY("session"))!)).toMatchObject({ subject: { kind: "anonymous" } });
    expect(sessions().at(-1)).toMatchObject({ anonymousId: localStorage.getItem(KEY("anon")) });
  });

  it("identify() while an anonymous session is being asked for: the user is signed in", async () => {
    server();
    const c = new Client("https://a.example", "wgt_1", "it");
    await c.config();
    const go = hold();
    const started = c.canStart();
    await flush();
    expect(sessions()).toEqual([expect.objectContaining({ anonymousId: expect.any(String) })]);
    c.setTokenProvider(() => "maria");
    go();
    await started;
    expect(c.subjectKind).toBe("user");
    expect(who()).toMatch(/^u/);
    expect(localStorage.getItem(KEY("session"))).toBeNull();
    expect(localStorage.getItem(KEY("anon"))).toBeNull();
  });

  it("identify() just after the wait, while the anonymous session is being asked for: the user is signed in and keeps theirs", async () => {
    server();
    work(await page("maria"), "conv_1");
    const next = new Client("https://a.example", "wgt_1", "it");
    await next.config();
    const go = hold();
    const started = next.canStart();
    await vi.advanceTimersByTimeAsync(IDENTIFY_GRACE_MS + 100);
    expect(sessions().at(-1)).toMatchObject({ anonymousId: expect.any(String) });
    next.setTokenProvider(() => "maria");
    go();
    await started;
    expect(next.subjectKind).toBe("user");
    expect(sessions().at(-1)).toMatchObject({ userToken: "maria" });
    expect(kept()).toEqual({ conversation: "conv_1", handoff: expect.any(String), notices: expect.any(String), lang: "en" });
  });

  it("identify() while a refused token's session is being asked for: the new user is signed in, nothing more is asked for the old one", async () => {
    server();
    const c = new Client("https://a.example", "wgt_1", "it");
    c.setTokenProvider(() => "bad");
    await c.config();
    const go = hold();
    const started = c.canStart();
    await flush();
    c.setTokenProvider(() => "maria");
    go();
    await started;
    expect(c.subjectKind).toBe("user");
    expect(sessions().map((s) => s.userToken ?? "anonymous")).toEqual(["bad", "maria"]);
  });

  it("identify(null) during the wait: one anonymous session, nothing of the signed-in user", async () => {
    server();
    work(await page("maria"), "conv_1");
    const next = new Client("https://a.example", "wgt_1", "it");
    await next.config();
    const started = next.canStart();
    await vi.advanceTimersByTimeAsync(1000);
    expect(next.setTokenProvider(null)).toBe(true);
    await started;
    expect(sessions()).toHaveLength(2); // maria's, then one for this page
    expect(sessions()[1]).toEqual(expect.objectContaining({ anonymousId: localStorage.getItem(KEY("anon")) }));
    expect(kept()).toEqual(nothing);
  });

  it("a new token function on a page in use clears nothing by itself: its session, started at once, decides", async () => {
    server();
    const c = await page("maria");
    work(c, "conv_1");
    const told: boolean[] = [];
    c.onIdentity = (first) => told.push(first);
    expect(c.setTokenProvider(() => "maria")).toBe(false); // e.g. a refreshed token
    await vi.waitFor(() => expect(sessions()).toHaveLength(2));
    await flush();
    expect(c.subjectKind).toBe("user");
    expect(kept()).toEqual({ conversation: "conv_1", handoff: expect.any(String), notices: expect.any(String), lang: "en" });
    expect(c.setTokenProvider(() => "luca")).toBe(false);
    await vi.waitFor(() => expect(kept()).toEqual(nothing));
    expect(sessions().at(-1)).toMatchObject({ userToken: "luca" });
    expect(told).toEqual([false]); // someone else, on a page that had a session: what it shows goes
  });

  it("asked twice during the wait: one session, with the anonymous id the browser keeps", async () => {
    server();
    work(await page("maria"), "conv_1");
    const next = new Client("https://a.example", "wgt_1", "it");
    await next.config();
    const both = Promise.all([next.canStart(), next.canStart()]);
    await vi.advanceTimersByTimeAsync(IDENTIFY_GRACE_MS);
    await both;
    expect(sessions()).toHaveLength(2); // maria's, then this page's
    expect(sessions()[1]).toEqual(expect.objectContaining({ anonymousId: localStorage.getItem(KEY("anon")) }));
  });

  it("a page that kept a signed-in user's state waits for identify() (a moment after it loaded), then keeps it all", async () => {
    server();
    work(await page("maria"), "conv_1");
    const next = new Client("https://a.example", "wgt_1", "it");
    await next.config();
    const started = next.canStart(); // e.g. the panel opened at once (data-open, inline)
    await vi.advanceTimersByTimeAsync(IDENTIFY_GRACE_MS - 100);
    expect(sessions()).toHaveLength(1);
    next.setTokenProvider(() => "maria");
    await Promise.all([started, next.canStart()]); // e.g. the kept conversation loads meanwhile
    expect(sessions()).toHaveLength(2); // one for this page
    expect(sessions().at(-1)).toMatchObject({ userToken: "maria" });
    expect(kept()).toEqual({ conversation: "conv_1", handoff: expect.any(String), notices: expect.any(String), lang: "en" });
  });

  it("no identify() within the wait: the page goes on anonymously, with nothing of the signed-in user", async () => {
    server();
    work(await page("maria"), "conv_1");
    const next = new Client("https://a.example", "wgt_1", "it");
    await next.config();
    const started = next.canStart();
    await vi.advanceTimersByTimeAsync(IDENTIFY_GRACE_MS - 1);
    expect(sessions()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await started;
    expect(sessions().at(-1)).toMatchObject({ anonymousId: expect.any(String) });
    expect(kept()).toEqual(nothing);
  });

  it("without a signed-in user's state kept, a page never waits for identify()", async () => {
    server();
    for (const before of [undefined, "bad"]) {
      localStorage.clear();
      await page(before); // an anonymous or a refused visitor
      const next = new Client("https://a.example", "wgt_1", "it");
      await next.config();
      await next.canStart(); // with no timer run, a wait would hang here
    }
    expect(vi.getTimerCount()).toBe(0);
  }, 2000);

  it("an anonymous visitor keeps theirs across pages, with or without identify(null) or a token function that returns null", async () => {
    server();
    work(await page(), "conv_1");
    const anon = localStorage.getItem(KEY("anon"));
    expect(new Client("https://a.example", "wgt_1", "it").setTokenProvider(null)).toBe(false);
    await page(null);
    await page();
    expect(kept()).toEqual({ conversation: "conv_1", handoff: expect.any(String), notices: expect.any(String), lang: "en" });
    expect(localStorage.getItem(KEY("anon"))).toBe(anon);
  });
});

describe("client language", () => {
  it("a session started in another language is not reused", async () => {
    const started: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const path = new URL(url).pathname;
        if (path === "/v1/sessions") {
          started.push((JSON.parse(String(init!.body)) as { locale?: string }).locale);
          return new Response(JSON.stringify({ token: `tok${started.length}`, expiresAt: new Date(Date.now() + 3600_000).toISOString(), subject: { id: "a", kind: "anonymous", name: null } }), { status: 201 });
        }
        return new Response(JSON.stringify({ id: "conv_1", title: null, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" }), { status: 201 });
      }),
    );
    await new Client("https://a.example", "wgt_1", "it").createConversation();
    await new Client("https://a.example", "wgt_1", "it").createConversation(); // reused
    const c = new Client("https://a.example", "wgt_1", "it");
    c.setLocale("fr");
    await c.createConversation();
    expect(started).toEqual(["it", "fr"]);
  });

  it("a session asked for in the previous language and answered after a change is dropped, not kept for the new one", async () => {
    const started: string[] = [];
    const auth: string[] = [];
    let answerFirst = () => {};
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const path = new URL(url).pathname;
        if (path === "/v1/sessions") {
          const { locale } = JSON.parse(String(init!.body)) as { locale: string };
          started.push(locale);
          // The first answer comes only after the visitor chose another language.
          if (started.length === 1) await new Promise<void>((r) => (answerFirst = r));
          return new Response(JSON.stringify({ token: `tok-${locale}`, expiresAt: new Date(Date.now() + 3600_000).toISOString(), subject: { id: "a", kind: "anonymous", name: null } }), { status: 201 });
        }
        auth.push(new Headers(init?.headers).get("authorization") ?? "");
        return new Response(JSON.stringify({ id: "conv_1", title: null, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" }), { status: 201 });
      }),
    );
    const c = new Client("https://a.example", "wgt_1", "en");
    const created = c.createConversation();
    await vi.waitFor(() => expect(started).toEqual(["en"]));
    c.setLocale("it");
    answerFirst();
    await created;
    expect(started).toEqual(["en", "it"]);
    expect(auth).toEqual(["Bearer tok-it"]);
    expect(JSON.parse(localStorage.getItem(KEY("session"))!)).toMatchObject({ token: "tok-it", locale: "it" });
    // The next request reuses the Italian one.
    await c.createConversation();
    expect([started.length, auth.at(-1)]).toEqual([2, "Bearer tok-it"]);
  });
});

describe("client connection", () => {
  const session = { token: "tok", expiresAt: new Date(Date.now() + 3600_000).toISOString(), subject: { id: "s", kind: "anonymous", name: null } };
  const body = (text: string) =>
    new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode(text));
        c.close();
      },
    });

  it("offline: the answer says the connection is lost, and goes on once the browser is back online", async () => {
    let online = false;
    vi.spyOn(navigator, "onLine", "get").mockImplementation(() => online);
    const done = `id: 1\ndata: ${JSON.stringify({ seq: 1, runId: "run_1", ts: "2026-01-01T00:00:00Z", type: "run.completed", data: { usage: null } })}\n\n`;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (new URL(url).pathname === "/v1/sessions") return new Response(JSON.stringify(session), { status: 200 });
        if (!online) throw new TypeError("Failed to fetch");
        return { ok: true, status: 200, headers: new Headers(), body: body(done) } as unknown as Response;
      }),
    );
    const c = new Client("https://a.example", "wgt_1", "it");
    const states: boolean[] = [];
    const events: string[] = [];
    const streaming = c.streamRun("run_1", (e) => events.push(e.type), new AbortController().signal, (lost) => states.push(lost));
    await vi.waitFor(() => expect(states).toEqual([true]));
    online = true;
    window.dispatchEvent(new Event("online"));
    await streaming;
    expect(states).toEqual([true, false]);
    expect(events).toEqual(["run.completed"]);
  });

  it("a conversation is followed from where an earlier page left it, and each new position is told", async () => {
    const sent: (string | null)[] = [];
    const abort = new AbortController();
    const event = { id: 8, conversationId: "conv_1", ts: "2026-01-01T00:00:00Z", type: "conversation.updated", data: { conversation: {} } };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (new URL(url).pathname === "/v1/sessions") return new Response(JSON.stringify(session), { status: 200 });
        sent.push(new Headers(init?.headers).get("last-event-id"));
        return { ok: true, status: 200, headers: new Headers(), body: body(`id: 8\ndata: ${JSON.stringify(event)}\n\n`) } as unknown as Response;
      }),
    );
    const c = new Client("https://a.example", "wgt_1", "it");
    const positions: string[] = [];
    const seen: unknown[] = [];
    const following = c.followConversation("conv_1", (e) => (seen.push(e), abort.abort()), abort.signal, "7", (p) => positions.push(p));
    await following;
    expect(sent[0]).toBe("7");
    expect(seen).toHaveLength(1);
    expect(positions).toEqual(["8"]);
  });
});

describe("client connection, stalled", () => {
  it("a stream that stalls when the browser goes offline is reopened once it is back, from the last event", async () => {
    let online = true;
    vi.spyOn(navigator, "onLine", "get").mockImplementation(() => online);
    const session = { token: "tok", expiresAt: new Date(Date.now() + 3600_000).toISOString(), subject: { id: "s", kind: "anonymous", name: null } };
    const frame = (seq: number, type: string, data: unknown) => `id: ${seq}\ndata: ${JSON.stringify({ seq, runId: "run_1", ts: "2026-01-01T00:00:00Z", type, data })}\n\n`;
    const sent: (string | null)[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (new URL(url).pathname === "/v1/sessions") return new Response(JSON.stringify(session), { status: 200 });
        sent.push(new Headers(init?.headers).get("last-event-id"));
        const first = sent.length === 1;
        const body = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(new TextEncoder().encode(first ? frame(1, "message.started", { messageId: "m" }) : frame(2, "run.completed", { usage: null })));
            // The first connection then stays silent, as a stalled one does.
            if (first) init!.signal!.addEventListener("abort", () => c.error(new DOMException("aborted", "AbortError")));
            else c.close();
          },
        });
        return { ok: true, status: 200, headers: new Headers(), body } as unknown as Response;
      }),
    );
    const c = new Client("https://a.example", "wgt_1", "it");
    const states: boolean[] = [];
    const events: string[] = [];
    const streaming = c.streamRun("run_1", (e) => events.push(e.type), new AbortController().signal, (lost) => states.push(lost));
    await vi.waitFor(() => expect(events).toEqual(["message.started"]));
    online = false;
    window.dispatchEvent(new Event("offline"));
    await vi.waitFor(() => expect(states).toEqual([true]));
    online = true;
    window.dispatchEvent(new Event("online"));
    await streaming;
    expect(sent).toEqual([null, "1"]);
    expect(states).toEqual([true, false]);
    expect(events).toEqual(["message.started", "run.completed"]);
  });
});
