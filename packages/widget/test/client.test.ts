// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "../src/client.js";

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
    expect(c.storageKind).toBe("local");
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

  it("follows the widget setting once the config is loaded, unless the page chose", async () => {
    window.localStorage.setItem(KEY("conversation"), "conv_previous_visitor");
    vi.stubGlobal("fetch", configWith({ storage: "session" }));
    const c = new Client("https://a.example", "wgt_1", "it");
    await c.config();
    expect(c.storageKind).toBe("session");
    expect(c.get("conversation")).toBeNull();
    expect(c.setStorage("session")).toBe(false); // no change, nothing to read again

    const pinned = new Client("https://a.example", "wgt_1", "it", "local");
    await pinned.config();
    expect(pinned.storageKind).toBe("local");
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

describe("client streams", () => {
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
