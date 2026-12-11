/**
 * Console: an answer without text whose run handed the conversation to a person (the visitor saw only the handoff
 * message) reads "Handed off to a person." in the Inbox and the conversation views instead of an empty bubble, and
 * offers no "Correct this answer" (1.0.47); an offer of a person (the Yes/No card) is not an answer either, and the wait
 * of a request reads in words. The console modules run on a small stand-in for the browser's DOM, in English.
 */
import { beforeAll, describe, expect, it } from "vitest";

/** Just enough of a DOM element for the console's h() helper. */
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
  addEventListener() {}
  removeEventListener() {}
  dispatchEvent() {
    return true;
  }
  showModal() {}
  close() {}
  contains() {
    return false;
  }
  querySelector() {
    return null;
  }
  querySelectorAll() {
    return [];
  }
  focus() {}
}

type Message = { role: string; content: string; status: string; author?: { name: string } | null; citations: unknown[]; handoffProposed?: boolean };
let messageBody: (m: Message, trace?: { handoff: boolean }) => El;
let correctButton: (msgs: Message[], i: number, assistantId: string) => El | null;
let waitState: (c: Record<string, unknown>) => string;

beforeAll(async () => {
  const g = globalThis as Record<string, unknown>;
  const storage = () => {
    const m = new Map<string, string>();
    return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) };
  };
  g.HTMLElement = El;
  g.Event = class {};
  g.document = {
    documentElement: new El("html"),
    body: new El("body"),
    head: new El("head"),
    visibilityState: "visible",
    createElement: (tag: string) => new El(tag),
    createElementNS: (_ns: string, tag: string) => new El(tag),
    createTextNode: (t: string) => t,
    getElementById: () => new El("div"),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
  };
  g.window = { addEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {} }) };
  g.localStorage = storage();
  g.sessionStorage = storage();
  g.location = { hash: "#/account", pathname: "/admin/", search: "" };
  g.history = { replaceState() {} };
  Object.defineProperty(globalThis, "navigator", { value: { languages: ["en"], language: "en" }, configurable: true });
  (g.sessionStorage as { setItem: (k: string, v: string) => void }).setItem("m-ai-a-admin-key", "ga_cs_test");
  g.fetch = async (url: string) => {
    const body = String(url).split("?")[0] === "/v1/admin/me" ? { type: "user", id: "usr_1", name: "Anna", role: "editor", permissions: ["knowledge:write"], tenantId: "ten_1", brand: {} } : { items: [] };
    return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
  };
  // @ts-expect-error plain browser module without types
  const auth = await import("../static/admin/lib/auth.js");
  await auth.signedIn();
  // @ts-expect-error plain browser module without types
  ({ messageBody, waitState } = await import("../static/admin/views/conversations.js"));
  // @ts-expect-error plain browser module without types
  ({ correctButton } = await import("../static/admin/views/answers.js"));
});

const question: Message = { role: "user", content: "Vorrei parlare con una persona dell'ufficio", status: "complete", citations: [] };
const handedOff: Message = { role: "assistant", content: "", status: "complete", citations: [] };
const answered: Message = { role: "assistant", content: "Si chiede all'anagrafe.", status: "complete", citations: [] };

describe("console: a turn that only handed the conversation over", () => {
  it("says it was handed off to a person, instead of an empty bubble", () => {
    const body = messageBody(handedOff, { handoff: true });
    expect(body.textContent).toBe("Handed off to a person.");
    expect(body.className).toBe("body muted");
    // An answer with text shows its text, also when its run handed over too.
    expect(messageBody(answered, { handoff: true }).textContent).toBe("Si chiede all'anagrafe.");
    // Without a trace that says so, nothing is made up.
    expect(messageBody(handedOff).textContent).toBe("");
    expect(messageBody(handedOff, { handoff: false }).textContent).toBe("");
    // An answer still being written is not one that handed over.
    expect(messageBody({ ...handedOff, status: "streaming" }, { handoff: true }).textContent).toBe("");
    // A person's reply and a visitor's message are shown as written.
    expect(messageBody({ ...handedOff, author: { name: "Maria" } }, { handoff: true }).textContent).toBe("");
    expect(messageBody(question, { handoff: true }).textContent).toBe(question.content);
  });

  it("offers no correction of a turn that only handed over, and one of any other answer", () => {
    expect(correctButton([question, handedOff], 1, "ast_1", { handoff: true })).toBeNull();
    expect(correctButton([question, { ...handedOff, content: "  \n" }], 1, "ast_1", { handoff: true })).toBeNull();
    expect(correctButton([question, answered], 1, "ast_1", { handoff: true })?.textContent).toBe("Correct this answer");
    // A model may end without text after a tool: that answer can still be corrected.
    expect(correctButton([question, handedOff], 1, "ast_1", { handoff: false })?.textContent).toBe("Correct this answer");
    expect(correctButton([question, handedOff], 1, "ast_1")?.textContent).toBe("Correct this answer");
  });
});

describe("console: an offer of a person and the wait (1.0.47)", () => {
  const offer: Message = { role: "assistant", content: "", status: "complete", citations: [], handoffProposed: true };
  const said = "Per questa pratica posso metterti in contatto con l'ufficio.";

  it("an offer of a person is not an answer: no correction, and it says what the visitor was asked", () => {
    expect(correctButton([question, offer], 1, "ast_1")).toBeNull();
    expect(correctButton([question, { ...offer, content: said }], 1, "ast_1")).toBeNull();
    expect(messageBody(offer).textContent).toBe("Asked the visitor whether they want to talk to a person.");
    // The model's words, then what it asked.
    expect(messageBody({ ...offer, content: said }).textContent).toBe(`${said}Asked the visitor whether they want to talk to a person.`);
    // Any other answer, and a person's reply, as before.
    expect(correctButton([question, { ...answered, handoffProposed: false }], 1, "ast_1")?.textContent).toBe("Correct this answer");
    expect(messageBody({ ...offer, content: said, author: { name: "Maria" } }).textContent).toBe(said);
  });

  it("the wait in words: so far and until when, or how it ended and how long the visitor waited", () => {
    const at = (ms: number) => new Date(Date.now() + ms).toISOString();
    const waiting = waitState({ mode: "assistant", waitingSince: at(-125_000), handoffExpiresAt: at(55_000) });
    expect(waiting).toMatch(/^waiting for 2 min · ends at .+ if nobody joins$/);
    expect(waitState({ mode: "assistant", waitingSince: at(-125_000), handoffExpiresAt: null })).toBe("waiting for 2 min");
    // Asked again a minute ago, ten after a hand-back: the visitor's wait, not the queue's; handed back and not asked again,
    // the queue's.
    const again = { mode: "assistant", waitingSince: at(-600_000), handoffAskedAt: at(-65_000) };
    expect(waitState({ ...again, handoffExpiresAt: at(115_000) })).toMatch(/^waiting for 1 min · ends at /);
    expect(waitState({ ...again, handoffExpiresAt: null })).toBe("waiting for 10 min");
    // Handed back and not asked again: in the queue since the hand-back, the earlier request's time aside.
    expect(waitState({ mode: "assistant", waitingSince: at(-125_000), handoffEnded: "released", handoffAskedAt: at(-900_000), handoffExpiresAt: null })).toBe("waiting for 2 min");
    expect(waitState({ mode: "assistant", handoffEnded: "expired", handoffWaitedSeconds: 180 })).toBe("Nobody joined in time · waited 3 min");
    expect(waitState({ mode: "assistant", handoffEnded: "cancelled", handoffWaitedSeconds: 20 })).toBe("Cancelled by the visitor · waited less than a minute");
    // A person joined: how long the visitor waited for them; a wait that ended before 1.0.47 is not known.
    expect(waitState({ mode: "human", waitingSince: null, handoffEnded: null, handoffWaitedSeconds: 75 })).toBe("waited 1 min");
    expect(waitState({ mode: "assistant", handoffEnded: "resolved", handoffWaitedSeconds: null })).toBe("");
  });
});
