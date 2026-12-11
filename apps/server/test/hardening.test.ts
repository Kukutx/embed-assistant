/**
 * Production hardening without a database: model deadlines and failover, the circuit breaker,
 * concurrency caps, helper time limits, run admission, personal data masking, page URLs,
 * languages, rate-limit keys, SSRF ranges and small parsing guards.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { AnthropicChat } from "../src/models/anthropic.js";
import { OpenAICompatibleChat } from "../src/models/openaiCompatible.js";
import { ModelRegistry, withTimeoutDefaults, type ModelsFile } from "../src/models/registry.js";
import { ModelError, type ChatChunk, type ChatModel, type ChatRequest } from "../src/models/types.js";
import { contextualQuery, withPreviousQuestion } from "../src/runs/assist.js";
import { classifyQuestion } from "../src/runs/guardrails.js";
import { draftReply } from "../src/runs/draft.js";
import { RunExecutor } from "../src/runs/executor.js";
import { citationTitle } from "../src/runs/prompt.js";
import { newTimings, noteFailover, withRunTimings } from "../src/runs/timings.js";
import { previewText } from "../src/http/routes/help.js";
import { cleanContext } from "../src/http/routes/chat.js";
import { pageUrlOnly, partitaIvaValid, redactPii } from "../src/lib/pii.js";
import { RateLimiter } from "../src/lib/rateLimit.js";
import { localizedDefault, messages, preferredLanguage } from "../src/i18n/messages.js";
import { isMetadataAddress, isPrivateAddress, safeFetch } from "../src/knowledge/safeFetch.js";
import { jsonTooDeep, retryAfterMs } from "../src/knowledge/connectors/jsonApi.js";
import { createLogger } from "../src/lib/log.js";
import { DEFAULT_HANDOFF_MESSAGE, DEFAULT_REFUSAL_MESSAGE, DEFAULT_SUPPORT_MESSAGE } from "@m-ai-a/protocol";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const req = (signal = new AbortController().signal): ChatRequest => ({ system: "", messages: [], question: "", sources: [], maxOutputTokens: 10, signal });
const extractiveFile = (): ModelsFile => ({ deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"], fast: ["extractive"] } });

const sse = (frames: unknown[]) => frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join("");
/** An upstream that sends its headers (and maybe some frames), then nothing until the call is aborted. */
function stallingFetch(o: { frames?: unknown[]; beforeHeaders?: boolean; contentType?: string } = {}): typeof fetch {
  return (async (_url: string, init: RequestInit) => {
    const signal = init.signal!;
    if (o.beforeHeaders) return new Promise<Response>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
    const body = new ReadableStream<Uint8Array>({
      start(ctrl) {
        if (o.frames) ctrl.enqueue(new TextEncoder().encode(sse(o.frames)));
        signal.addEventListener("abort", () => ctrl.error(signal.reason));
      },
    });
    return new Response(body, { headers: { "content-type": o.contentType ?? "text/event-stream" } });
  }) as typeof fetch;
}

const collect = async (stream: AsyncIterable<{ deploymentId: string; chunk: ChatChunk }>) => {
  const out: string[] = [];
  for await (const { deploymentId, chunk } of stream) if (chunk.type === "text") out.push(`${deploymentId}:${chunk.text}`);
  return out;
};

describe("model deadlines", () => {
  const stalled = (o: Parameters<typeof stallingFetch>[0], times: { first?: number; total?: number } = {}) =>
    new OpenAICompatibleChat({ id: "local", baseUrl: "http://llm.test/v1", model: "m", requiresKey: false, firstTokenTimeoutMs: times.first ?? 100, timeoutMs: times.total ?? 5000, fetch: stallingFetch(o) });

  it("turns a stream that stalls after the headers into a retryable error", async () => {
    const err = await (async () => {
      for await (const _ of stalled({}).stream(req())) void _;
    })().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ModelError);
    expect((err as ModelError).retryable).toBe(true);
    expect((err as ModelError).message).toMatch(/no first token within 100 ms/);
  });

  it("also when the server never sends headers", async () => {
    const err = await (async () => {
      for await (const _ of stalled({ beforeHeaders: true }).stream(req())) void _;
    })().catch((e: unknown) => e);
    expect(err).toMatchObject({ name: "ModelError", retryable: true });
  });

  it("falls back to the next deployment (the extractive mode) instead of failing the run", async () => {
    const failovers: string[] = [];
    const r = new ModelRegistry(extractiveFile(), { onFailover: (from) => failovers.push(from) });
    r.register(stalled({}), ["standard"]);
    const started = Date.now();
    const out = await collect(r.stream("standard", { ...req(), sources: [] }));
    expect(out[0]).toMatch(/^extractive:/);
    expect(failovers).toEqual(["local"]);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("does not splice another answer in after the first token", async () => {
    const failovers: string[] = [];
    const r = new ModelRegistry(extractiveFile(), { onFailover: (from) => failovers.push(from) });
    r.register(stalled({ frames: [{ choices: [{ delta: { content: "Hello" } }] }] }, { first: 100, total: 300 }), ["standard"]);
    const seen: string[] = [];
    const err = await (async () => {
      for await (const { deploymentId, chunk } of r.stream("standard", req())) if (chunk.type === "text") seen.push(`${deploymentId}:${chunk.text}`);
    })().catch((e: unknown) => e);
    expect(seen).toEqual(["local:Hello"]);
    expect(err).toMatchObject({ name: "ModelError", retryable: false });
    expect((err as Error).message).toMatch(/no complete answer within 300 ms/);
    expect(failovers).toEqual([]);
  });

  it("counts reasoning as the model answering (only the total limit applies then)", async () => {
    const m = stalled({ frames: [{ choices: [{ delta: { reasoning_content: "Thinking…" } }] }] }, { first: 100, total: 400 });
    const err = await (async () => {
      for await (const _ of m.stream(req())) void _;
    })().catch((e: unknown) => e);
    expect((err as Error).message).toMatch(/no complete answer within 400 ms/);
    expect((err as ModelError).retryable).toBe(true);
  });

  it("leaves a caller's abort alone", async () => {
    const c = new AbortController();
    setTimeout(() => c.abort(new Error("cancelled")), 30);
    const err = await (async () => {
      for await (const _ of stalled({}, { first: 5000 }).stream(req(c.signal))) void _;
    })().catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(ModelError);
  });

  it("applies the first-token limit to Claude too", async () => {
    const m = new AnthropicChat({ id: "claude", model: "claude-haiku-5-5", apiKey: "sk-test", firstTokenTimeoutMs: 100, timeoutMs: 5000, fetch: stallingFetch() });
    const err = await (async () => {
      for await (const _ of m.stream(req())) void _;
    })().catch((e: unknown) => e);
    expect(err).toMatchObject({ name: "ModelError", retryable: true });
    expect((err as Error).message).toMatch(/no first token/);
  });

  it("fills in time limits from the environment", () => {
    const file = withTimeoutDefaults(
      {
        deployments: [
          { id: "a", provider: "anthropic", model: "m" },
          { id: "o", provider: "openai-compatible", model: "m", baseUrl: "http://x", requiresKey: false, vision: false, firstTokenTimeoutMs: 9000 },
          { id: "extractive", provider: "builtin-extractive" },
        ],
        aliases: { standard: ["a", "o", "extractive"] },
      },
      { MODEL_FIRST_TOKEN_TIMEOUT_MS: 15_000, ANTHROPIC_TIMEOUT_MS: 90_000 },
    );
    expect(file.deployments[0]).toMatchObject({ firstTokenTimeoutMs: 15_000, timeoutMs: 90_000 });
    expect(file.deployments[1]).toMatchObject({ firstTokenTimeoutMs: 9000 });
  });
});

class Flaky implements ChatModel {
  readonly provider = "test";
  readonly model = "flaky";
  calls = 0;
  healthy = false;
  constructor(readonly id = "flaky") {}
  available() {
    return true;
  }
  async *stream(): AsyncIterable<ChatChunk> {
    this.calls++;
    if (!this.healthy) throw new ModelError("connection refused", true);
    yield { type: "text", text: "fine" };
  }
}

describe("circuit breaker", () => {
  it("skips a deployment that keeps failing, then probes it after the cool-down", async () => {
    const opened: string[] = [];
    const r = new ModelRegistry(extractiveFile(), { circuit: { failures: 2, cooldownMs: 80 }, onCircuitOpen: (d) => opened.push(d) });
    const flaky = new Flaky();
    r.register(flaky, ["standard"]);
    for (let i = 0; i < 4; i++) expect((await collect(r.stream("standard", req())))[0]).toMatch(/^extractive:/);
    expect(flaky.calls).toBe(2);
    expect(opened).toEqual(["flaky"]);

    await sleep(100);
    await collect(r.stream("standard", req())); // the probe fails: paused again
    expect(flaky.calls).toBe(3);
    expect(opened).toEqual(["flaky", "flaky"]);
    await collect(r.stream("standard", req()));
    expect(flaky.calls).toBe(3);

    flaky.healthy = true;
    await sleep(100);
    expect(await collect(r.stream("standard", req()))).toEqual(["flaky:fine"]);
    expect(await collect(r.stream("standard", req()))).toEqual(["flaky:fine"]);
    expect(flaky.calls).toBe(5);
  });

  it("fails fast when every deployment of an alias is paused", async () => {
    const r = new ModelRegistry({ deployments: [], aliases: { gpu: [] } }, { circuit: { failures: 1, cooldownMs: 60_000 } });
    const flaky = new Flaky("gpu");
    r.register(flaky, ["gpu"]);
    await expect(collect(r.stream("gpu", req()))).rejects.toThrow(/connection refused/);
    await expect(collect(r.stream("gpu", req()))).rejects.toThrow(/paused/);
    expect(flaky.calls).toBe(1);
  });

  it("does not count calls the caller gave up on", async () => {
    class Slow implements ChatModel {
      readonly id = "slow";
      readonly provider = "test";
      readonly model = "slow";
      calls = 0;
      available() {
        return true;
      }
      async *stream(r: ChatRequest): AsyncIterable<ChatChunk> {
        this.calls++;
        await new Promise((_, reject) => r.signal.addEventListener("abort", () => reject(r.signal.reason)));
        yield { type: "text", text: "never" };
      }
    }
    const r = new ModelRegistry(extractiveFile(), { circuit: { failures: 1, cooldownMs: 60_000 } });
    const slow = new Slow();
    r.register(slow, ["standard"]);
    for (let i = 0; i < 3; i++) expect(await r.complete("standard", { system: "", prompt: "x", timeoutMs: 20 })).toBeNull();
    expect(slow.calls).toBe(3);
  });

  it("lets only the probing call end its probe", async () => {
    // Each call fails at once, or waits until its caller gives up.
    class Scripted implements ChatModel {
      readonly id = "gpu";
      readonly provider = "test";
      readonly model = "gpu";
      calls = 0;
      constructor(private readonly plan: ("wait" | "fail")[]) {}
      available() {
        return true;
      }
      async *stream(r: ChatRequest): AsyncIterable<ChatChunk> {
        const step = this.plan[this.calls++] ?? "fail";
        if (step === "fail") throw new ModelError("connection refused", true);
        await new Promise((_, reject) => r.signal.addEventListener("abort", () => reject(r.signal.reason), { once: true }));
        yield { type: "text", text: "never" };
      }
    }
    const r = new ModelRegistry(extractiveFile(), { circuit: { failures: 1, cooldownMs: 50 } });
    const gpu = new Scripted(["wait", "fail", "wait"]);
    r.register(gpu, ["standard"]);
    const old = new AbortController();
    const oldCall = collect(r.stream("standard", req(old.signal))).catch(() => null);
    await sleep(10);
    expect((await collect(r.stream("standard", req())))[0]).toMatch(/^extractive:/); // fails: paused
    await sleep(60);
    const probe = new AbortController();
    const probeCall = collect(r.stream("standard", req(probe.signal))).catch(() => null);
    await sleep(10);
    expect(gpu.calls).toBe(3);
    // The older call gives up: the probe still runs, so the next call skips the deployment.
    old.abort(new Error("cancelled"));
    await oldCall;
    expect((await collect(r.stream("standard", req())))[0]).toMatch(/^extractive:/);
    expect(gpu.calls).toBe(3);
    // The probe gives up: the next call probes.
    probe.abort(new Error("cancelled"));
    await probeCall;
    await collect(r.stream("standard", req()));
    expect(gpu.calls).toBe(4);
  });

  it("stores a safe failover reason, not the provider's text", async () => {
    const t = newTimings();
    await withRunTimings(t, async () => {
      noteFailover("gw", new ModelError("upstream 503: invalid key sk-secret-123", true, 503));
      noteFailover("local", new ModelError("no first token within 100 ms", true));
      noteFailover("other", new ModelError("connection failed: sk-secret-123", true), "helper");
    });
    expect(t.failovers).toEqual([
      { deployment: "gw", error: "HTTP 503", phase: "answer" },
      { deployment: "local", error: "timeout", phase: "answer" },
      { deployment: "other", error: "error", phase: "helper" },
    ]);
  });

  it("sends calls past a deployment's maxConcurrent to the next one", async () => {
    vi.stubGlobal("fetch", async () => new Response(sse([{ choices: [{ delta: { content: "local" } }] }]) + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } }));
    try {
      const r = new ModelRegistry({
        deployments: [
          { id: "local", provider: "openai-compatible", model: "m", baseUrl: "http://llm.test/v1", requiresKey: false, vision: false, maxConcurrent: 1 },
          { id: "extractive", provider: "builtin-extractive" },
        ],
        aliases: { standard: ["local", "extractive"] },
      });
      const first = r.stream("standard", req())[Symbol.asyncIterator]();
      expect((await first.next()).value).toMatchObject({ deploymentId: "local" });
      expect((await collect(r.stream("standard", req())))[0]).toMatch(/^extractive:/);
      await first.return?.(undefined);
      expect(await collect(r.stream("standard", req()))).toEqual(["local:local"]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("the caller's check before a failover", () => {
  /** A first deployment that fails (retryable, before any text) and a second that answers. */
  const two = () => {
    const r = new ModelRegistry({ deployments: [], aliases: { standard: [] } });
    const second = new Flaky("second");
    second.healthy = true;
    r.register(second, ["standard"]);
    r.register(new Flaky("first"), ["standard"]);
    return { r, second };
  };

  it("is awaited once before the next deployment is tried", async () => {
    const { r } = two();
    let asked = 0;
    const check = async () => void asked++;
    expect(await collect(r.stream("standard", { ...req(), beforeFailover: check }))).toEqual(["second:fine"]);
    expect(asked).toBe(1);
    expect(await r.complete("standard", { system: "", prompt: "x", beforeFailover: check })).toBe("fine");
    expect(asked).toBe(2);
  });

  it("ends the call with what it throws: no other deployment is tried, and complete() throws it too", async () => {
    const { r, second } = two();
    const stop = () => Promise.reject(new Error("stop here"));
    await expect(collect(r.stream("standard", { ...req(), beforeFailover: stop }))).rejects.toThrow("stop here");
    await expect(r.complete("standard", { system: "", prompt: "x", beforeFailover: stop })).rejects.toThrow("stop here");
    expect(second.calls).toBe(0);
    // Without one, a helper call fails over as before.
    expect(await r.complete("standard", { system: "", prompt: "x" })).toBe("fine");
  });

  it("is asked again before each later deployment, not only the first failover", async () => {
    const r = new ModelRegistry({ deployments: [], aliases: { standard: [] } });
    const third = new Flaky("third");
    third.healthy = true;
    const second = new Flaky("second");
    r.register(third, ["standard"]);
    r.register(second, ["standard"]);
    r.register(new Flaky("first"), ["standard"]);
    let asked = 0;
    // Passes before the second deployment, stops before the third.
    const check = () => (++asked === 1 ? Promise.resolve() : Promise.reject(new Error("stop here")));
    await expect(collect(r.stream("standard", { ...req(), beforeFailover: check }))).rejects.toThrow("stop here");
    expect([asked, second.calls, third.calls]).toEqual([2, 1, 0]);
  });
});

describe("extractive-only view", () => {
  it("answers without a language model, even for an alias that has none", async () => {
    const r = new ModelRegistry({ deployments: [], aliases: { standard: [] } });
    r.register(new Flaky("llm"), ["standard"]);
    const view = r.forTenant("ten_1").extractiveOnly();
    expect(view.hasLanguageModel("standard")).toBe(false);
    expect(r.forTenant("ten_1").hasLanguageModel("standard")).toBe(true);
    expect(await view.complete("standard", { system: "", prompt: "x" })).toBeNull();
    const out = await collect(view.stream("standard", { ...req(), language: "it" }));
    expect(out.join("")).toContain(messages("it").extractiveNothing.split(" ")[0]!);
  });
});

describe("helper time limits", () => {
  class Hanging implements ChatModel {
    readonly id = "hanging";
    readonly provider = "test";
    readonly model = "hanging";
    available() {
      return true;
    }
    async *stream(r: ChatRequest): AsyncIterable<ChatChunk> {
      await new Promise((_, reject) => r.signal.addEventListener("abort", () => reject(r.signal.reason)));
      yield { type: "text", text: "late" };
    }
  }
  const registry = () => {
    const r = new ModelRegistry(extractiveFile(), { helperTimeouts: { rewriteMs: 50, guardrailMs: 60 } });
    r.register(new Hanging(), ["standard", "fast"]);
    return r;
  };

  it("come from the configuration", async () => {
    const r = registry();
    expect(r.helperTimeouts).toEqual({ guardrailMs: 60, rewriteMs: 50, suggestionsMs: 6000, handoffSummaryMs: 8000 });
    expect(r.forTenant("t").helperTimeouts.rewriteMs).toBe(50);
    const started = Date.now();
    const earlier = [{ role: "user" as const, content: "parking permit" }, { role: "assistant" as const, content: "…" }];
    const q = await contextualQuery(r, { alias: "fast", question: "and the cost?", history: earlier, useModel: true });
    // The question as written; the previous question goes into a second search, as for every short follow-up.
    expect(q).toBe("and the cost?");
    expect(withPreviousQuestion("and the cost?", earlier)).toBe("parking permit and the cost?");
    const g = await classifyQuestion(
      { models: r, log: createLogger("silent") },
      { alias: "fast", question: "hello", guardrails: { blockedTerms: [], blockedTopics: [], moderation: true, promptInjection: false, checkAnswers: false, refusalMessage: "no", supportMessage: "help" } },
    );
    expect(g).toBeNull();
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe("run admission", () => {
  const executor = () =>
    new RunExecutor(null as never, null as never, new ModelRegistry(extractiveFile()), createLogger("silent"), {
      secretsKey: Buffer.alloc(32),
      allowPrivateNetworks: false,
      maxConcurrent: 1,
      queueMax: 1,
      perIpMax: 1,
    });

  it("caps runs in all and per client IP, and refuses new ones while draining", () => {
    const x = executor();
    const a = x.reserve("198.51.100.1");
    expect(typeof a).toBe("object");
    expect(x.reserve("198.51.100.1")).toBe("ip");
    const b = x.reserve("198.51.100.2");
    expect(typeof b).toBe("object");
    expect(x.reserve("198.51.100.3")).toBe("busy");
    (a as { release(): void }).release();
    (a as { release(): void }).release(); // twice is harmless
    expect(typeof x.reserve("198.51.100.3")).toBe("object");
    x.drain();
    expect(x.accepting).toBe(false);
    expect(x.reserve("198.51.100.4")).toBe("draining");
  });
});

describe("personal data", () => {
  it("masks Italian tax codes in any case, also with letters for digits", () => {
    expect(redactPii("il mio CF è RSSMRA85T10A562S, grazie")).toBe("il mio CF è [tax id], grazie");
    expect(redactPii("cf rssmra85t10a562s")).toBe("cf [tax id]");
    expect(redactPii("omocodia RSSMRA85T1LA562S")).toBe("omocodia [tax id]");
    expect(redactPii("codice pratica ABCDEF12345678")).toBe("codice pratica ABCDEF12345678");
  });

  it("masks Italian phone numbers", () => {
    for (const p of ["+39 333 123 4567", "+393331234567", "333 1234567", "3331234567", "333-123-4567", "02 1234567", "06 12345678", "0471 123456", "+39 06 1234 5678", "0039 02 12345678"]) {
      expect(redactPii(`chiamami al ${p} grazie`), p).toBe("chiamami al [phone] grazie");
    }
  });

  it("masks VAT numbers with a valid check digit", () => {
    expect(partitaIvaValid("12345678903")).toBe(true);
    expect(partitaIvaValid("12345678901")).toBe(false);
    expect(redactPii("P.IVA IT12345678903")).toBe("P.IVA [vat]");
    expect(redactPii("partita IVA 12345678903")).toBe("partita IVA [vat]");
  });

  it("keeps dates, opening hours, amounts and short numbers", () => {
    for (const t of ["il 15/01/2026", "dal 2026-01-15", "orario 08.30-12.30", "orario 08:30 - 12:30", "importo 12.345.678 euro", "pratica n. 12345", "versione 1.2.3", "CAP 24065"]) {
      expect(redactPii(t), t).toBe(t);
    }
  });

  it("keeps only the origin and path of page addresses", () => {
    expect(pageUrlOnly("https://www.comune.example/servizi/tari.php?pratica=123&token=abc#top")).toBe("https://www.comune.example/servizi/tari.php");
    expect(pageUrlOnly("https://user:pw@www.comune.example/a")).toBe("https://www.comune.example/a");
    expect(pageUrlOnly("javascript:alert(1)")).toBeNull();
    expect(pageUrlOnly("not a url")).toBeNull();
    expect(cleanContext({ url: "https://x.example/p?id=7", title: "P", locale: "it" })).toEqual({ url: "https://x.example/p", title: "P", locale: "it" });
    expect(cleanContext({ url: "ftp://x.example/p", title: "P" })).toEqual({ title: "P" });
    expect(cleanContext(undefined)).toBeUndefined();
  });

  it("stores rate-limit keys as an HMAC, never the IP address", () => {
    const a = new RateLimiter(null as never, Buffer.from("secret-one"));
    const b = new RateLimiter(null as never, Buffer.from("secret-two"));
    const key = a.storedKey("run:ip:203.0.113.9");
    expect(key).toMatch(/^run:ip:[A-Za-z0-9_-]{32}$/);
    expect(key).not.toContain("203.0.113.9");
    expect(a.storedKey("run:ip:203.0.113.9")).toBe(key);
    expect(a.storedKey("run:ip:203.0.113.10")).not.toBe(key);
    expect(b.storedKey("run:ip:203.0.113.9")).not.toBe(key);
  });
});

describe("languages", () => {
  it("has the Italian texts", () => {
    expect(messages("it").extractiveIntro).toBe("Ecco cosa ho trovato nelle fonti disponibili:");
    expect(messages("it").extractiveNothing).toMatch(/rivolgiti all'ufficio competente\.$/);
  });

  it("replaces the built-in English defaults, never a text the admin wrote", () => {
    expect(localizedDefault(DEFAULT_HANDOFF_MESSAGE, "it", "handoff")).toBe(messages("it").handoff);
    expect(localizedDefault(DEFAULT_REFUSAL_MESSAGE, "de", "guardrailRefusal")).toBe(messages("de").guardrailRefusal);
    expect(localizedDefault(DEFAULT_SUPPORT_MESSAGE, "it-IT", "guardrailSupport")).toBe(messages("it").guardrailSupport);
    expect(localizedDefault("Ti ricontatteremo entro un giorno.", "en", "handoff")).toBe("Ti ricontatteremo entro un giorno.");
    // Portuguese has texts since 1.0.43; a language without any gets the default language's (English unless set).
    expect(localizedDefault(DEFAULT_HANDOFF_MESSAGE, "pt", "handoff")).toBe(messages("pt").handoff);
    expect(localizedDefault(DEFAULT_HANDOFF_MESSAGE, "ru", "handoff")).toBe(DEFAULT_HANDOFF_MESSAGE);
  });

  it("reads the operator's language from Accept-Language", () => {
    expect(preferredLanguage("it-IT,it;q=0.9,en-US;q=0.8")).toBe("it");
    expect(preferredLanguage("ru-RU,de;q=0.5,en;q=0.7")).toBe("en");
    expect(preferredLanguage("pt-BR,de;q=0.5,en;q=0.7")).toBe("pt");
    expect(preferredLanguage("*")).toBeNull();
    expect(preferredLanguage(undefined)).toBeNull();
  });

  it("writes draft errors in the operator's language", async () => {
    const draft = draftReply({ sql: null as never, models: new ModelRegistry(extractiveFile()), log: createLogger("silent") }, {
      conversation: { id: "conv_1", tenant_id: "ten_a", subject_kind: "anonymous" } as never,
      assistant: { model_alias: "standard" } as never,
      operatorLocale: "it",
    });
    await expect(draft).rejects.toThrow(/^Per preparare una bozza serve un modello linguistico/);
  });
});

describe("sources quality", () => {
  it("does not repeat the page title in citations", () => {
    expect(citationTitle({ title: "Servizio: Carta d'identità", heading: "Carta d'identità" })).toBe("Servizio: Carta d'identità");
    expect(citationTitle({ title: "TARI", heading: "Pagamento › Scadenze" })).toBe("TARI › Scadenze");
    expect(citationTitle({ title: "TARI", heading: "TARI › Scadenze" })).toBe("TARI › Scadenze");
    expect(citationTitle({ title: "TARI", heading: null })).toBe("TARI");
  });

  it("strips HTML from help previews", () => {
    expect(previewText("<ul><li>Prenota <strong>online</strong></li><li>Paga</li></ul>")).toBe("Prenota online Paga");
    expect(previewText("Use `a < b` and **bold**")).toBe("Use a < b and bold");
  });
});

describe("parsing guards", () => {
  it("measures JSON nesting without parsing", () => {
    expect(jsonTooDeep("[".repeat(65) + "]".repeat(65))).toBe(true);
    expect(jsonTooDeep("[".repeat(64) + "]".repeat(64))).toBe(false);
    expect(jsonTooDeep(`{"a":"${"[".repeat(200)}"}`)).toBe(false);
    expect(jsonTooDeep(`{"a":"\\"${"{".repeat(100)}"}`)).toBe(false);
  });

  it("reads Retry-After", () => {
    expect(retryAfterMs("5")).toBe(5000);
    expect(retryAfterMs(new Date(Date.now() + 10_000).toUTCString())).toBeGreaterThan(8000);
    expect(retryAfterMs("soon")).toBeNull();
    expect(retryAfterMs(undefined)).toBeNull();
  });
});

describe("SSRF ranges", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("blocks IPv6 forms that carry IPv4 addresses, and metadata services always", () => {
    for (const a of ["::7f00:1", "::127.0.0.1", "2002:7f00:1::", "2001:0:4136:e378:8000:63bf:3fff:fdd2"]) expect(isPrivateAddress(a), a).toBe(true);
    expect(isPrivateAddress("2001:4860:4860::8888")).toBe(false);
    for (const a of ["169.254.169.254", "fd00:ec2::254", "::ffff:169.254.169.254"]) expect(isMetadataAddress(a), a).toBe(true);
    expect(isMetadataAddress("127.0.0.1")).toBe(false);
  });

  it("refuses metadata services even where private networks are allowed, and never names resolved addresses", async () => {
    await expect(safeFetch("http://169.254.169.254/latest/meta-data/", { allowPrivate: true })).rejects.toThrow(/blocked address/);
    const err = await safeFetch("http://localhost:8080/", { allowPrivate: false }).catch((e: unknown) => e as Error);
    const text = `${err.message} ${(err.cause as Error | undefined)?.message ?? ""}`;
    expect(text).toMatch(/blocked address/);
    expect(text).not.toMatch(/127\.0\.0\.1|::1/);
  });
});
