/**
 * Private assistants: what may leave the network. Helpers, search models and topic analysis never
 * use a model less private than the first one that answers `private`; `private` fails closed; the
 * location rule is a fixed list; wildcards on public suffixes let nothing in.
 */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { Origin, wildcardOrigin } from "@embed-assistant/protocol";
import { isOriginAllowed, publicSuffixWildcard } from "../src/auth/origin.js";
import { loadConfig } from "../src/config.js";
import type { Sql } from "../src/db/pool.js";
import { judgeAlias } from "../src/evals/evals.js";
import { capacityAlerts, capacityThresholds } from "../src/insights/capacity.js";
import { analysisPlan, collectQuestions, digestPayload, groupWithModel, type QuestionStat, topicOf } from "../src/insights/topics.js";
import { blockedBy, FetchBlockedError, guardedFetch, refusedBeforeLookup } from "../src/knowledge/safeFetch.js";
import { encrypt } from "../src/lib/crypto.js";
import { createLogger } from "../src/lib/log.js";
import { buildChatModel, ConnectionSync, connectionLocation, privateProblem } from "../src/models/connections.js";
import { dataLocation, isLocalModelUrl, privacyClass } from "../src/models/location.js";
import { defaultModelsFile, ModelRegistry, readModelsFile, type ModelsFile } from "../src/models/registry.js";
import { type ChatChunk, type ChatModel, type ChatRequest, ModelError } from "../src/models/types.js";
import { auxAlias, helperModels } from "../src/runs/assist.js";
import { ON_NETWORK, OUTSIDE } from "./fixtures/locations.js";

class Model implements ChatModel {
  calls = 0;
  /** Refuses every call, like a server that is down. */
  down = false;
  /** Holds each call until it resolves or the call is cancelled, like a slow server. */
  gate: Promise<void> | null = null;
  /** Thrown by every call while set. */
  fail: Error | null = null;
  readonly model: string;
  constructor(
    readonly id: string,
    readonly provider: string,
    readonly baseUrl?: string,
    readonly privateOverride?: boolean,
    private readonly ready = true,
  ) {
    this.model = id;
  }
  available() {
    return this.ready;
  }
  async *stream(r: ChatRequest): AsyncIterable<ChatChunk> {
    this.calls++;
    if (this.gate) await Promise.race([this.gate, new Promise((_, no) => r.signal.addEventListener("abort", () => no(r.signal.reason), { once: true }))]);
    if (this.fail) throw this.fail;
    if (this.down) throw new ModelError("connection refused", true);
    yield { type: "text", text: this.id };
  }
}
const local = (id: string, ready = true) => new Model(id, "openai-compatible", "http://gpu:8000/v1", undefined, ready);
const cloud = (id: string, trusted?: boolean, ready = true) => new Model(id, "anthropic", undefined, trusted, ready);
const quotesOnly = (): ModelsFile => ({ deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"], fast: ["extractive"], private: ["extractive"] } });
const req = (): ChatRequest => ({ system: "s", messages: [{ role: "user", content: "q" }], question: "q", sources: [], maxOutputTokens: 10, signal: AbortSignal.timeout(5000) });
const text = async (it: AsyncIterable<{ chunk: ChatChunk }>) => {
  let out = "";
  for await (const { chunk } of it) if (chunk.type === "text") out += chunk.text;
  return out;
};
const ids = (r: ModelRegistry, alias: string) => r.describe().find((x) => x.alias === alias)?.deployments.map((d) => d.id);
/** How a client fails when the address guard refuses the address a name resolved to. */
const guardRefusal = (always = false) =>
  Object.assign(new ModelError("connection failed: fetch failed", true), { cause: new TypeError("fetch failed", { cause: new FetchBlockedError("blocked address: a name resolves to a private or reserved network", always) }) });
/** A trusted console connection by name, refused by the guard once resolved, while private addresses may not be called. */
const refusedByName = (id: string) => Object.assign(cloud(id, true), { outside: true, baseUrl: `http://${id}.lan/v1`, fail: guardRefusal() as Error | null });
const pause = (ms: number) => new Promise((ok) => setTimeout(ok, ms));

describe("where a model sends the data", () => {
  it("counts only a fixed list of addresses as this network", () => {
    for (const u of ON_NETWORK) expect(isLocalModelUrl(u), u).toBe(true);
    for (const u of [...OUTSIDE, "file:///etc/passwd", "data:text/plain,hi", "not a url", "", null, undefined]) expect(isLocalModelUrl(u), String(u)).toBe(false);
  });

  it("follows the operator's word over the address", () => {
    expect(dataLocation({ provider: "openai-compatible", baseUrl: "http://proxy:4000/v1", privateOverride: false })).toBe("external");
    expect(privacyClass({ provider: "openai-compatible", baseUrl: "http://proxy:4000/v1", privateOverride: false })).toBe("external");
    expect(privacyClass({ provider: "anthropic", privateOverride: true })).toBe("trusted");
    expect(privacyClass({ provider: "openai-compatible", baseUrl: "http://gpu:8000/v1" })).toBe("network");
    expect(privacyClass({ provider: "builtin" })).toBe("network");
    // Claude is outside whatever its address: a relay on this network forwards outside.
    expect(dataLocation({ provider: "anthropic", baseUrl: "http://localhost:4000" })).toBe("external");
    expect(privacyClass({ provider: "anthropic", baseUrl: "http://localhost:4000" })).toBe("external");
    expect(privacyClass({ provider: "anthropic", baseUrl: "http://localhost:4000", privateOverride: true })).toBe("trusted");
  });

  it("counts console connections as outside while this server may not call private addresses", () => {
    const gpu = { provider: "openai-compatible", baseUrl: "http://gpu:8000/v1" };
    expect(connectionLocation(gpu, true)).toBe("network");
    expect(connectionLocation(gpu, false)).toBe("external");
    expect(connectionLocation({ provider: "anthropic", baseUrl: "http://localhost:4000" }, true)).toBe("external");
    const forPrivate = { aliases: ["private"], trustedPrivate: false };
    expect(privateProblem({ ...gpu, ...forPrivate }, true)).toBe(false);
    expect(privateProblem({ ...gpu, ...forPrivate }, false)).toBe(true);
    expect(privateProblem({ provider: "anthropic", baseUrl: "http://localhost:4000", ...forPrivate }, true)).toBe(true);
    expect(privateProblem({ provider: "anthropic", baseUrl: "http://localhost:4000", aliases: ["private"], trustedPrivate: true }, true)).toBe(false);
    // The built model says the same, so the registry leaves it out of private.
    const target = { id: "mdl_1", provider: "openai-compatible" as const, baseUrl: "http://gpu:8000/v1", model: "m", apiKey: null };
    expect(privacyClass(buildChatModel(target, true))).toBe("network");
    expect(privacyClass(buildChatModel(target, false))).toBe("external");
    // Trusted: it may serve private either way, as an outside model while private addresses may not be called.
    const trusted = buildChatModel({ ...target, trustedPrivate: true }, false);
    expect([privacyClass(trusted), dataLocation(trusted)]).toEqual(["trusted", "external"]);
    expect(privacyClass(buildChatModel({ ...target, trustedPrivate: true }, true))).toBe("network");
  });

  it("lists for private only the server providers on this network or trusted for it", () => {
    const base = { SECRET_KEY: "test-secret-key-0123456789abcdefghijkl" };
    const file = (env: Record<string, string>) => defaultModelsFile(loadConfig({ ...base, ...env }));
    const priv = (env: Record<string, string>) => {
      const info = new ModelRegistry(file(env)).describe().find((x) => x.alias === "private")!;
      return { ids: info.deployments.map((d) => d.id), dropped: (info.dropped ?? []).map((d) => d.id) };
    };
    // Outside ones are not listed, so no alert stays that the admin cannot clear.
    expect(priv({ OLLAMA_BASE_URL: "https://ollama.example.com" })).toEqual({ ids: ["extractive"], dropped: [] });
    expect(priv({ OLLAMA_BASE_URL: "http://100.64.0.7:11434" })).toEqual({ ids: ["extractive"], dropped: [] });
    expect(priv({ OLLAMA_BASE_URL: "http://100.64.0.7:11434", OLLAMA_PRIVATE: "true" })).toEqual({ ids: ["ollama", "extractive"], dropped: [] });
    expect(priv({ OLLAMA_BASE_URL: "http://ollama:11434", OLLAMA_PRIVATE: "false" })).toEqual({ ids: ["extractive"], dropped: [] });
    expect(priv({ ANTHROPIC_API_KEY: "k" })).toEqual({ ids: ["extractive"], dropped: [] });
    expect(priv({ ANTHROPIC_API_KEY: "k", ANTHROPIC_PRIVATE: "false", OPENAI_API_KEY: "k", OLLAMA_BASE_URL: "http://ollama:11434" })).toEqual({ ids: ["ollama", "extractive"], dropped: [] });
    // Models on this network first, then trusted outside ones; the fast Claude model never serves it.
    expect(priv({ ANTHROPIC_API_KEY: "k", ANTHROPIC_PRIVATE: "true", OLLAMA_BASE_URL: "http://ollama:11434" })).toEqual({ ids: ["ollama", "anthropic", "extractive"], dropped: [] });
    // An Ollama server outside with a Claude key: nothing answers private but quotes, and the console says so.
    const lan = new ModelRegistry(file({ OLLAMA_BASE_URL: "http://gpu.lan:11434", ANTHROPIC_API_KEY: "k" }));
    expect(lan.aliasProblems(["private"])).toEqual([{ alias: "private", code: "private_alias_missing" }]);
    const search = file({ EMBEDDINGS_BASE_URL: "https://emb.example.com/v1", EMBEDDINGS_MODEL: "e", EMBEDDINGS_PRIVATE: "true", RERANK_BASE_URL: "http://rerank:8000", RERANK_MODEL: "r", RERANK_PRIVATE: "false" });
    expect([search.embeddings?.private, search.rerank?.private]).toEqual([true, false]);

    const r = new ModelRegistry(file({ OLLAMA_BASE_URL: "http://100.64.0.7:11434", OLLAMA_PRIVATE: "true" }));
    expect(r.describe().find((x) => x.alias === "private")!.deployments[0]).toMatchObject({ id: "ollama", location: "external", trustedPrivate: true });
  });

  it("warns when models.json lists an outside model for private, and does not use it", () => {
    const dir = mkdtempSync(join(tmpdir(), "ea-models-"));
    const path = join(dir, "models.json");
    writeFileSync(
      path,
      JSON.stringify({
        deployments: [
          { id: "cloud", provider: "openai-compatible", baseUrl: "https://api.example.com/v1", model: "m", requiresKey: false },
          { id: "dpa", provider: "openai-compatible", baseUrl: "https://eu.example.com/v1", model: "m", requiresKey: false, private: true },
          { id: "extractive", provider: "builtin-extractive" },
        ],
        aliases: { standard: ["cloud"], private: ["cloud", "dpa", "extractive"] },
      }),
    );
    const { file, warnings } = readModelsFile(path, {});
    expect(warnings.join("\n")).toMatch(/aliases\.private lists "cloud"/);
    expect(warnings.join("\n")).not.toMatch(/"dpa"/);
    const r = new ModelRegistry(file);
    expect(ids(r, "private")).toEqual(["dpa", "extractive"]);
    expect(r.describe().find((x) => x.alias === "private")).toMatchObject({
      dropped: [{ id: "cloud" }],
      problems: [{ code: "private_model_dropped", deployment: "cloud" }, { code: "private_outside_only" }],
    });
  });

  it("warns when only trusted outside models are left to answer private, and names an alias no model serves", () => {
    const r = new ModelRegistry(quotesOnly());
    r.register(cloud("dpa", true), ["private"]);
    expect(r.aliasProblems(["private"])).toEqual([{ alias: "private", code: "private_outside_only" }]);
    r.register(local("gpu"), ["private"]);
    expect(r.aliasProblems(["private"])).toEqual([]);
    // The model on this network is down: the trusted one answers, and that is said.
    const down = new ModelRegistry(quotesOnly());
    down.register(cloud("dpa", true), ["private"]);
    down.register(local("gpu", false), ["private"]);
    expect(down.aliasProblems(["private"])).toEqual([{ alias: "private", code: "private_outside_only" }]);
    // Quotes only is another problem (nothing answers), not this one.
    expect(new ModelRegistry(quotesOnly()).aliasProblems(["private"])).toEqual([{ alias: "private", code: "private_alias_missing" }]);
    // A custom alias nobody serves: standard answers, and that is said.
    expect(r.aliasProblems(["support", "standard"])).toEqual([{ alias: "support", code: "alias_missing" }]);
  });
});

describe("the private alias", () => {
  it("uses no outside model that is not trusted with private data", async () => {
    const r = new ModelRegistry(quotesOnly());
    const outside = cloud("cloud");
    r.register(outside, ["private"]);
    r.register(local("gpu"), ["private"]);
    expect(r.firstAvailable("private")!.id).toBe("gpu");
    expect(await text(r.stream("private", req()))).toBe("gpu");
    expect(outside.calls).toBe(0);
    // A trusted outside model comes after the one on this network.
    r.register(cloud("dpa", true), ["private"]);
    expect(r.firstAvailable("private")!.id).toBe("gpu");
  });

  it("asks models on this network first, trusted outside ones after them, unless the admin's saved order says otherwise", () => {
    const r = new ModelRegistry(quotesOnly());
    r.register(local("gpu"), ["private"]);
    // The tenant's trusted connection comes after the server's model on this network.
    r.setTenantDeployments("t", [{ model: cloud("mdl_dpa", true), aliases: ["private"] }]);
    expect(ids(r.forTenant("t"), "private")).toEqual(["gpu", "mdl_dpa", "extractive"]);
    expect(r.forTenant("t").dataLimit("private")).toBe("network");
    expect(r.forTenant("t").aliasProblems(["private"])).toEqual([]);
    // Within each class the tenant's own models still come first.
    r.setTenantDeployments("t", [{ model: cloud("mdl_dpa", true), aliases: ["private"] }, { model: local("mdl_gpu"), aliases: ["private"] }]);
    expect(ids(r.forTenant("t"), "private")).toEqual(["mdl_gpu", "gpu", "mdl_dpa", "extractive"]);
    // A saved order is kept, and the console says the data goes outside first.
    r.setTenantOrders("t", { private: { order: ["mdl_dpa"], unused: [] } });
    expect(r.forTenant("t").firstAvailable("private")!.id).toBe("mdl_dpa");
    expect(r.forTenant("t").aliasProblems(["private"])).toEqual([{ alias: "private", code: "private_outside_first" }]);
  });

  it("counts a model on this network as down while it keeps failing", async () => {
    const r = new ModelRegistry(quotesOnly(), { circuit: { failures: 2, cooldownMs: 60_000 } });
    const gpu = local("gpu");
    gpu.down = true;
    r.register(cloud("dpa", true), ["private"]);
    r.register(gpu, ["private"]);
    expect(await text(r.stream("private", req()))).toBe("dpa");
    expect(r.aliasProblems(["private"])).toEqual([]);
    expect(await text(r.stream("private", req()))).toBe("dpa");
    // Paused now: the trusted one answers, helpers may follow it, and the console says so.
    expect(gpu.calls).toBe(2);
    expect(r.aliasProblems(["private"])).toEqual([{ alias: "private", code: "private_outside_only" }]);
    expect(r.dataLimit("private")).toBe("trusted");
  });

  it("keeps saying so until the model on this network answers again", async () => {
    const r = new ModelRegistry(quotesOnly(), { circuit: { failures: 2, cooldownMs: 50 } });
    const gpu = local("gpu");
    gpu.down = true;
    r.register(cloud("dpa", true), ["private"]);
    r.register(gpu, ["private"]);
    const problems = () => r.aliasProblems(["private"]).map((p) => p.code);
    await text(r.stream("private", req()));
    await text(r.stream("private", req()));
    expect(problems()).toEqual(["private_outside_only"]);
    // Cool-down over, no call yet: still said, while the next call tries it first again.
    await new Promise((ok) => setTimeout(ok, 80));
    expect(problems()).toEqual(["private_outside_only"]);
    expect(r.dataLimit("private")).toBe("network");
    // A call probes it.
    let release = () => {};
    gpu.gate = new Promise((ok) => (release = ok));
    gpu.down = false;
    const probe = text(r.stream("private", req()));
    await new Promise((ok) => setTimeout(ok, 10));
    expect(gpu.calls).toBe(3);
    expect(problems()).toEqual(["private_outside_only"]);
    expect(r.dataLimit("private")).toBe("trusted");
    // It answers: nothing to say.
    release();
    expect(await probe).toBe("gpu");
    expect(problems()).toEqual([]);
    expect(r.dataLimit("private")).toBe("network");

    // Without a circuit: from the first failure until it answers.
    const plain = new ModelRegistry(quotesOnly());
    const g = local("gpu");
    g.down = true;
    plain.register(cloud("dpa", true), ["private"]);
    plain.register(g, ["private"]);
    expect(await text(plain.stream("private", req()))).toBe("dpa");
    expect(plain.aliasProblems(["private"]).map((p) => p.code)).toEqual(["private_outside_only"]);
    expect(plain.dataLimit("private")).toBe("network");
    g.down = false;
    expect(await text(plain.stream("private", req()))).toBe("gpu");
    expect(plain.aliasProblems(["private"])).toEqual([]);
  });

  it("names a console connection this server may not call, instead of other advice", async () => {
    const r = new ModelRegistry(quotesOnly());
    const gpu = local("gpu");
    r.register(gpu, ["private"]);
    // Private addresses may not be called: one trusted, one saved earlier without the trust.
    const conn = (id: string, ip: string, trustedPrivate: boolean) => ({
      model: buildChatModel({ id, provider: "openai-compatible", baseUrl: `http://${ip}:8000/v1`, model: "m", apiKey: null, trustedPrivate }, false),
      aliases: ["private"],
    });
    r.setTenantDeployments("t", [conn("mdl_lan6", "10.0.0.6", true), conn("mdl_lan9", "10.0.0.9", false), { model: cloud("mdl_dpa", true), aliases: ["private"] }]);
    const t = r.forTenant("t");
    expect(t.aliasProblems(["private"])).toEqual([
      { alias: "private", code: "model_unreachable", deployment: "mdl_lan6", fix: "outbound" },
      { alias: "private", code: "model_unreachable", deployment: "mdl_lan9", fix: "outbound" },
    ]);
    // A saved order puts it first: the data does not go there, nothing to warn about.
    r.setTenantOrders("t", { private: { order: ["mdl_lan6"], unused: [] } });
    expect(t.aliasProblems(["private"]).map((p) => p.code)).toEqual(["model_unreachable", "model_unreachable"]);
    expect(t.dataLimit("private")).toBe("network");
    // The model on this network is down: only the trusted service that can be called counts.
    gpu.down = true;
    await text(t.stream("private", req()));
    expect(t.aliasProblems(["private"]).map((p) => p.code)).toEqual(["model_unreachable", "model_unreachable", "private_outside_only"]);
    // Nothing left that can be called: quotes only, and said so.
    const only = new ModelRegistry(quotesOnly());
    only.setTenantDeployments("t", [conn("mdl_lan6", "10.0.0.6", true)]);
    expect(only.forTenant("t").aliasProblems(["private"]).map((p) => p.code)).toEqual(["model_unreachable", "private_alias_missing"]);
  });

  it("counts as not callable exactly the addresses the guard refuses", async () => {
    const refused = (baseUrl: string, allowPrivate: boolean) => buildChatModel({ id: "m", provider: "openai-compatible", baseUrl, model: "m", apiKey: null }, allowPrivate).refusedAddress;
    // Private, Tailscale and reserved ranges, and IPv6 forms that carry an IPv4 address: only while private addresses may not be called.
    const private_ = ["http://10.0.0.5/v1", "http://100.64.1.2/v1", "http://198.18.0.5", "http://192.0.0.5", "http://[2002:a00:5::1]", "http://[64:ff9b::a00:5]", "http://[::a00:5]", "http://[2001:0:a00:5::1]"];
    for (const u of private_) expect([u, refused(u, false), refused(u, true)]).toEqual([u, "outbound", undefined]);
    // Cloud metadata: never, whatever the setting.
    for (const u of ["http://169.254.169.254", "http://[fd00:ec2::254]", "http://100.100.100.200"]) expect([u, refused(u, true)]).toEqual([u, "address"]);
    // Names are checked once resolved (below); public addresses are fine.
    for (const u of ["http://gpu.lan:11434", "http://ollama:11434", "https://llm.example.com/v1"]) expect([u, refused(u, false)]).toEqual([u, undefined]);
    // One rule with the guard: it refuses them before connecting.
    for (const u of [...private_, "http://169.254.169.254"]) {
      expect(refusedBeforeLookup(new URL(u), false), u).not.toBeNull();
      await expect(guardedFetch(false)(u), u).rejects.toBeInstanceOf(FetchBlockedError);
    }
    // Both clients keep the guard's error, so its refusal is recognised (here before any connection).
    for (const provider of ["openai-compatible", "anthropic"] as const) {
      const m = buildChatModel({ id: "m", provider, baseUrl: "http://100.64.1.2/v1", model: "m", apiKey: "k" }, false);
      const err = await (async () => {
        try {
          for await (const _ of m.stream(req())) void _;
        } catch (e) {
          return e;
        }
      })();
      expect([provider, blockedBy(err) instanceof FetchBlockedError]).toEqual([provider, true]);
    }
  });

  it("learns that a name resolves to an address the guard refuses, until a call succeeds or its target changes", async () => {
    const r = new ModelRegistry(quotesOnly());
    r.register(local("gpu"), ["private"]);
    // A connection by name while private addresses may not be called: the guard refuses it after the lookup.
    const lan = Object.assign(cloud("mdl_lan", true), { outside: true, baseUrl: "http://gpu.lan:11434/v1" });
    const blocked = (always = false) =>
      Object.assign(new ModelError("connection failed: fetch failed", true), { cause: new TypeError("fetch failed", { cause: new FetchBlockedError("blocked address: gpu.lan resolves to a private or reserved network", always) }) });
    lan.fail = blocked();
    r.setTenantDeployments("t", [{ model: lan, aliases: ["private"], target: "a" }]);
    r.setTenantOrders("t", { private: { order: ["mdl_lan"], unused: [] } });
    const t = r.forTenant("t");
    expect(t.aliasProblems(["private"]).map((p) => p.code)).toEqual(["private_outside_first"]);
    expect(await text(t.stream("private", req()))).toBe("gpu");
    expect(t.aliasProblems(["private"])).toEqual([{ alias: "private", code: "model_unreachable", deployment: "mdl_lan", fix: "outbound" }]);
    // Another failure says nothing new; a call that succeeds clears it.
    lan.fail = null;
    expect(await text(t.stream("private", req()))).toBe("mdl_lan");
    expect(t.aliasProblems(["private"]).map((p) => p.code)).toEqual(["private_outside_first"]);
    // Refused again, then saved with another address: forgotten. Saved again unchanged: kept.
    lan.fail = blocked();
    await text(t.stream("private", req()));
    r.setTenantDeployments("t", [{ model: lan, aliases: ["private"], target: "a" }]);
    expect(t.aliasProblems(["private"]).map((p) => p.code)).toEqual(["model_unreachable"]);
    r.setTenantDeployments("t", [{ model: lan, aliases: ["private"], target: "b" }]);
    expect(t.aliasProblems(["private"]).map((p) => p.code)).toEqual(["private_outside_first"]);
    // A name that resolves to a cloud metadata service is refused whatever the setting: the address must change.
    const meta = Object.assign(cloud("mdl_meta", true), { outside: true, baseUrl: "http://metadata.example:80" });
    meta.fail = blocked(true);
    const on = new ModelRegistry(quotesOnly());
    on.setTenantDeployments("t", [{ model: meta, aliases: ["private"] }]);
    await text(on.forTenant("t").stream("private", req()));
    expect(on.forTenant("t").aliasProblems(["private"])).toContainEqual({ alias: "private", code: "model_unreachable", deployment: "mdl_meta", fix: "address" });
  });

  it("says why the guard refused a name: a metadata service always, a private address only while not allowed", async () => {
    // Answers of a stand-in DNS: nothing is looked up or called on the network.
    const dns = (await import("node:dns")).default;
    const { syncBuiltinESMExports } = await import("node:module");
    const real = dns.lookup;
    const answers: Record<string, string> = { "meta.test": "169.254.169.254", "lan.test": "10.0.0.5" };
    dns.lookup = ((host: string, _opts: unknown, cb: (e: null, a: { address: string; family: number }[]) => void) =>
      cb(null, [{ address: answers[host] ?? "192.0.2.1", family: 4 }])) as unknown as typeof dns.lookup;
    syncBuiltinESMExports();
    try {
      const refusal = async (url: string) => blockedBy(await guardedFetch(false)(url).then(() => null, (e: unknown) => e));
      expect((await refusal("http://meta.test/v1"))?.always).toBe(true);
      expect((await refusal("http://lan.test/v1"))?.always).toBe(false);
      // The same for addresses written as such (refused before any lookup).
      expect((await refusal("http://169.254.169.254/v1"))?.always).toBe(true);
      expect((await refusal("http://10.0.0.5/v1"))?.always).toBe(false);
    } finally {
      dns.lookup = real;
      syncBuiltinESMExports();
    }
  });

  it("keeps a private assistant's helper calls within its limit when the helper alias falls back to standard meanwhile", async () => {
    // The server defines no `fast` or `judge`; `private` is answered first by a trusted model.
    const r = new ModelRegistry({ deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"], private: ["extractive"] } });
    const std = cloud("cloud-std");
    r.register(std, ["standard"]);
    r.register(cloud("dpa", true), ["private"]);
    r.setTenantDeployments("t", [
      { model: refusedByName("mdl_fast"), aliases: ["fast"] },
      { model: refusedByName("mdl_judge"), aliases: ["judge"] },
    ]);
    const t = r.forTenant("t");
    expect(t.dataLimit("private")).toBe("trusted");
    // Chosen once per run, before any call.
    const aux = auxAlias(t, "private");
    const judge = judgeAlias(t, "private");
    expect([aux, judge]).toEqual(["fast", "judge"]);
    const helpers = helperModels(t, "private", aux);
    const judging = helperModels(t, "private", judge);
    // The first calls are refused; the next ones find `standard` behind the aliases: still never called.
    for (let i = 0; i < 3; i++) {
      expect(await helpers.complete(aux, { system: "s", prompt: "Mario Rossi" })).toBeNull();
      expect(await judging.complete(judge, { system: "s", prompt: "Mario Rossi" })).toBeNull();
    }
    expect(std.calls).toBe(0);
    // What the limit stops: the alias itself now leads there. New runs choose the assistant's own alias.
    expect(await t.complete(aux, { system: "s", prompt: "p" })).toBe("cloud-std");
    expect([auxAlias(t, "private"), judgeAlias(t, "private")]).toEqual(["private", "private"]);
  });

  it("tries a model refused by name again after the cool-down, one call at a time, when nothing else of its alias can be called", async () => {
    const r = new ModelRegistry({ deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"] } }, { circuit: { failures: 3, cooldownMs: 40 } });
    r.register(cloud("cloud-std"), ["standard"]);
    const lan = refusedByName("mdl_lan");
    r.setTenantDeployments("t", [{ model: lan, aliases: ["support"] }]);
    const t = r.forTenant("t");
    await expect(text(t.stream("support", req()))).rejects.toThrow(ModelError);
    // Meanwhile the standard models answer, without trying it.
    expect(await text(t.stream("support", req()))).toBe("cloud-std");
    expect(lan.calls).toBe(1);
    // After the cool-down: never from a view that calls no language model.
    await pause(50);
    expect(await text(t.extractiveOnly().stream("support", req()))).not.toBe("mdl_lan");
    expect(lan.calls).toBe(1);
    // Tried first, by one of two questions; still refused, both get an answer.
    let open!: () => void;
    lan.gate = new Promise((ok) => (open = ok));
    const first = text(t.stream("support", req()));
    const second = text(t.stream("support", req()));
    open();
    expect(await Promise.all([first, second])).toEqual(["cloud-std", "cloud-std"]);
    expect(lan.calls).toBe(2);
    expect(t.aliasProblems(["support"]).map((p) => p.code)).toEqual(["model_unreachable", "alias_missing"]);
    // Its name fixed: the next try answers and clears the mark.
    lan.gate = null;
    lan.fail = null;
    await pause(50);
    expect(await text(t.stream("support", req()))).toBe("mdl_lan");
    expect(t.aliasProblems(["support"])).toEqual([]);

    // Private alone: quotes meanwhile, and on a try that is refused again. A try that gets past the guard ends the mark.
    const p = new ModelRegistry({ deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"] } }, { circuit: { failures: 3, cooldownMs: 40 } });
    const gpu = refusedByName("mdl_gpu");
    p.setTenantDeployments("t", [{ model: gpu, aliases: ["private"] }]);
    const q = p.forTenant("t");
    const from = async () => {
      const got = new Set<string>();
      for await (const { deploymentId, chunk } of q.stream("private", req())) if (chunk.type === "text") got.add(deploymentId);
      return [...got];
    };
    await expect(from()).rejects.toThrow(ModelError);
    expect(await from()).toEqual(["extractive"]);
    await pause(50);
    expect(await from()).toEqual(["extractive"]);
    expect(gpu.calls).toBe(2);
    gpu.fail = new ModelError("connection refused", true);
    await pause(50);
    expect(await from()).toEqual(["extractive"]);
    expect(gpu.calls).toBe(3);
    expect(q.aliasProblems(["private"]).map((x) => x.code)).not.toContain("model_unreachable");
  });

  it("tries again only a model refused by name that is all its alias has, also after a cancelled try", async () => {
    const r = new ModelRegistry({ deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"] } }, { circuit: { failures: 3, cooldownMs: 40 } });
    r.register(cloud("cloud-std"), ["standard"]);
    // `support`: another model first, then one refused by name. `spare`: the latter alone, to mark it.
    const other = cloud("other");
    const lan = refusedByName("mdl_lan");
    // `lonely`: an address the guard always refuses, marked from `mixed` where it comes first.
    const fixed = Object.assign(cloud("mdl_fixed"), { refusedAddress: "outbound" as const, fail: guardRefusal() as Error | null });
    r.setTenantDeployments("t", [
      { model: other, aliases: ["support"] },
      { model: lan, aliases: ["support", "spare"] },
      { model: fixed, aliases: ["mixed", "lonely"] },
      { model: cloud("next"), aliases: ["mixed"] },
    ]);
    const t = r.forTenant("t");
    await expect(text(t.stream("spare", req()))).rejects.toThrow(ModelError);
    expect(await text(t.stream("mixed", req()))).toBe("next");
    await pause(50);
    // Its alias has another model: that one answers, the refused one waits for its turn.
    expect(await text(t.stream("support", req()))).toBe("other");
    expect(lan.calls).toBe(1);
    // An address refused whatever happens is never tried again on its own.
    expect(await text(t.stream("lonely", req()))).toBe("cloud-std");
    expect(fixed.calls).toBe(1);

    // A try cancelled meanwhile: the next call tries it again.
    lan.gate = new Promise(() => {});
    const stop = new AbortController();
    const cancelled = text(t.stream("spare", { ...req(), signal: stop.signal }));
    await pause(5);
    stop.abort(new Error("cancelled"));
    await expect(cancelled).rejects.toThrow("cancelled");
    expect(lan.calls).toBe(2);
    lan.gate = null;
    lan.fail = null;
    expect(await text(t.stream("spare", req()))).toBe("mdl_lan");
    expect(lan.calls).toBe(3);
  });

  it("starts a console connection afresh when its address, model or key changes, not when it is renamed", async () => {
    const key = Buffer.alloc(32, 7);
    const row = { id: "mdl_c", tenant_id: "t", name: "GPU", provider: "openai-compatible", base_url: "http://gpu.example:8000/v1", model: "m", aliases: ["support"], api_key_enc: null as string | null, vision: false, context_tokens: null, trusted_private: false, enabled: true, created_at: new Date(0), updated_at: new Date(1) };
    const sql = ((s: TemplateStringsArray) => Promise.resolve(s.join("").includes("FROM model_connections") ? [{ ...row }] : [])) as unknown as Sql;
    const r = new ModelRegistry(quotesOnly());
    const spy = vi.spyOn(r, "setTenantDeployments");
    const sync = new ConnectionSync({ sql, key, allowPrivate: true }, r, createLogger("silent"));
    const save = async (change: Partial<typeof row>) => {
      Object.assign(row, change, { updated_at: new Date(row.updated_at.getTime() + 1) });
      await sync.refresh();
    };
    await sync.refresh();
    await save({ name: "GPU office", aliases: ["support", "fast"], vision: true });
    await save({ base_url: "http://gpu2.example:8000/v1" });
    await save({ model: "m2" });
    await save({ api_key_enc: encrypt(key, "sk-one") });
    await save({ api_key_enc: encrypt(key, "sk-two") });
    const targets = spy.mock.calls.map(([, list]) => list[0]?.target);
    expect(targets).toHaveLength(6);
    // Renamed: the same target, so its failures still count (see the test above). Each other change: a new one.
    expect(targets[1]).toBe(targets[0]);
    expect(new Set(targets.slice(1)).size).toBe(5);
  });

  it("offers nothing from a model that cannot be called", async () => {
    const lan = (id: string, ip: string, extra: { vision?: boolean; trustedPrivate?: boolean; contextTokens?: number } = {}) =>
      buildChatModel({ id, provider: "openai-compatible", baseUrl: `http://${ip}:8000/v1`, model: "m", apiKey: null, ...extra }, false);
    // Private's only model sees images but cannot be called: no images, no language model.
    const p = new ModelRegistry(quotesOnly());
    p.setTenantDeployments("t", [{ model: lan("mdl_v", "10.0.0.6", { vision: true, trustedPrivate: true }), aliases: ["private"] }]);
    expect([p.forTenant("t").supportsVision("private"), p.forTenant("t").hasLanguageModel("private")]).toEqual([false, false]);
    // Fast's only model cannot be called: helpers of standard still reach a model.
    const s = new ModelRegistry(quotesOnly());
    s.register(cloud("cloud-std"), ["standard"]);
    s.setTenantDeployments("t", [
      { model: lan("mdl_f", "10.0.0.8"), aliases: ["fast"] },
      { model: lan("mdl_small", "10.0.0.9", { contextTokens: 2048 }), aliases: ["standard"] },
    ]);
    const t = s.forTenant("t");
    expect(await t.complete(auxAlias(t, "standard"), { system: "s", prompt: "p" })).toBe("cloud-std");
    // Nor does its context window size the requests.
    expect(t.contextTokens("standard")).toBeNull();
  });

  it("gives another alias whose models all cannot be called the standard models, never private", async () => {
    // The server defines no `private`: only the console connection serves it.
    const r = new ModelRegistry({ deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"] } });
    const std = cloud("cloud-std");
    r.register(std, ["standard"]);
    const lan = (id: string, ip: string, aliases: string[], trustedPrivate = false) => ({
      model: buildChatModel({ id, provider: "openai-compatible", baseUrl: `http://${ip}:8000/v1`, model: "m", apiKey: null, trustedPrivate }, false),
      aliases,
    });
    r.setTenantDeployments("t", [lan("mdl_u", "10.0.0.7", ["support"]), lan("mdl_p", "10.0.0.6", ["private"], true)]);
    const t = r.forTenant("t");
    expect(await text(t.stream("support", req()))).toBe("cloud-std");
    expect(t.aliasProblems(["support"])).toEqual([
      { alias: "support", code: "model_unreachable", deployment: "mdl_u", fix: "outbound" },
      { alias: "support", code: "alias_missing" },
    ]);
    // Private keeps its own rule: quotes only, nothing to the standard models.
    const before = std.calls;
    const quoted: string[] = [];
    for await (const { deploymentId } of t.stream("private", req())) quoted.push(deploymentId);
    expect(new Set(quoted)).toEqual(new Set(["extractive"]));
    expect(std.calls).toBe(before);
    expect(t.aliasProblems(["private"]).map((p) => p.code)).toEqual(["model_unreachable", "private_alias_missing"]);
    // One model of the alias that can be called is enough: it answers, and only the other is named.
    r.setTenantDeployments("t", [lan("mdl_u", "10.0.0.7", ["support"]), { model: cloud("mdl_ok"), aliases: ["support"] }]);
    expect(await text(t.stream("support", req()))).toBe("mdl_ok");
    expect(t.aliasProblems(["support"]).map((p) => p.code)).toEqual(["model_unreachable"]);
  });

  it("answers with quotes only when nothing may serve it, and says so", async () => {
    const r = new ModelRegistry({ deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"] } });
    const standard = cloud("cloud");
    r.register(standard, ["standard"]);
    expect(r.hasAlias("private")).toBe(false);
    expect(r.hasLanguageModel("private")).toBe(false);
    expect(r.firstAvailable("private")!.provider).toBe("builtin");
    await text(r.stream("private", req()));
    expect(standard.calls).toBe(0);
    expect(r.aliasProblems(["private", "standard"])).toEqual([{ alias: "private", code: "private_alias_missing" }]);
    // Other unknown aliases still fall back to standard.
    expect(await text(r.stream("support", req()))).toBe("cloud");
    // Only outside models listed: quotes only too.
    const only = new ModelRegistry(quotesOnly());
    only.setTenantDeployments("t", [{ model: cloud("mdl_x"), aliases: ["private"] }]);
    expect(only.forTenant("t").firstAvailable("private")!.provider).toBe("builtin");
    expect(only.forTenant("t").aliasProblems(["private"])).toEqual([
      { alias: "private", code: "private_model_dropped", deployment: "mdl_x" },
      { alias: "private", code: "private_alias_missing" },
    ]);
  });

  it("gives helper calls and the judge no model less private than the first one answering private", async () => {
    const r = new ModelRegistry(quotesOnly());
    const fast = cloud("cloud-fast");
    r.register(local("gpu"), ["private"]);
    r.register(fast, ["fast", "standard"]);
    expect(auxAlias(r, "private")).toBe("private");
    expect(auxAlias(r, "standard")).toBe("fast");
    // Only private promises anything: helpers of a site's own alias, or of standard on this network, use fast.
    expect(auxAlias(r, "support")).toBe("fast");
    const std = new ModelRegistry(quotesOnly());
    std.register(local("gpu"), ["standard"]);
    std.register(cloud("cloud-fast"), ["fast"]);
    expect(auxAlias(std, "standard")).toBe("fast");
    expect(judgeAlias(r, "private")).toBe("private");
    r.register(cloud("judge-cloud"), ["judge"]);
    expect(judgeAlias(r, "private")).toBe("private");
    expect(judgeAlias(r, "standard")).toBe("judge");
    // Fast models on this network may help.
    const n = new ModelRegistry(quotesOnly());
    n.register(local("gpu"), ["private"]);
    n.register(local("gpu-fast"), ["fast"]);
    expect(auxAlias(n, "private")).toBe("fast");
    // Trusted ones only while a trusted model answers private (a failover), and never an outside one.
    const failover = (gpuUp: boolean) => {
      const x = new ModelRegistry(quotesOnly());
      x.register(cloud("dpa", true), ["private"]);
      x.register(local("gpu", gpuUp), ["private"]);
      x.register(cloud("dpa-fast", true), ["fast", "judge"]);
      return x;
    };
    expect([auxAlias(failover(true), "private"), judgeAlias(failover(true), "private")]).toEqual(["private", "private"]);
    expect([auxAlias(failover(false), "private"), judgeAlias(failover(false), "private")]).toEqual(["fast", "judge"]);
    const mixed = failover(false);
    mixed.register(cloud("cloud-fast"), ["fast", "judge"]);
    expect([auxAlias(mixed, "private"), judgeAlias(mixed, "private")]).toEqual(["private", "private"]);

    // A paused outside fast model still counts: it answers again after the cool-down.
    const p = new ModelRegistry(quotesOnly(), { circuit: { failures: 1, cooldownMs: 60_000 } });
    p.register(local("gpu"), ["private"]);
    p.register(local("gpu-fast"), ["fast"]);
    const flaky = cloud("cloud-fast");
    flaky.down = true;
    p.register(flaky, ["fast"]);
    expect(await text(p.stream("fast", req()))).toBe("gpu-fast");
    expect(await text(p.stream("fast", req()))).toBe("gpu-fast");
    expect(flaky.calls).toBe(1);
    expect(auxAlias(p, "private")).toBe("private");

    // Private with quotes only: the helper is skipped, never sent to fast.
    const q = new ModelRegistry(quotesOnly());
    const outside = cloud("cloud-fast");
    q.register(outside, ["fast"]);
    expect(auxAlias(q, "private")).toBe("private");
    expect(await q.complete(auxAlias(q, "private"), { system: "s", prompt: "p" })).toBeNull();
    expect(outside.calls).toBe(0);
  });

  it("uses outside search models for private assistants only when trusted", () => {
    const file = (embPrivate?: boolean): ModelsFile => ({
      ...quotesOnly(),
      embeddings: { id: "emb", baseUrl: "https://emb.example.com/v1", model: "e", ...(embPrivate !== undefined ? { private: embPrivate } : {}) },
      rerank: { id: "rr", baseUrl: "http://rerank:8000", model: "r" },
    });
    const r = new ModelRegistry(file());
    r.register(local("gpu"), ["private"]);
    r.register(cloud("cloud"), ["standard"]);
    expect(r.searchFor("private").embeddings).toBeNull();
    expect(r.searchFor("private").reranker?.id).toBe("rr");
    expect(r.searchFor("standard").embeddings?.id).toBe("emb");
    // In the quotes-only view too: the alias decides, not the moment.
    expect(r.extractiveOnly().searchFor("standard").embeddings?.id).toBe("emb");
    const info = r.describe().find((x) => x.alias === "private")!;
    expect(info.search).toEqual({
      embeddings: { id: "emb", model: "e", location: "external", used: false, region: "unknown" },
      reranker: { id: "rr", model: "r", location: "network", used: true, region: "unknown" },
    });
    expect(r.describe().find((x) => x.alias === "standard")!.search!.embeddings).toMatchObject({ used: true });
    // A site's own alias promises nothing.
    expect(r.searchFor("support").embeddings?.id).toBe("emb");
    // Trusted embeddings only while a trusted model answers private (a failover).
    const trusted = (gpuUp: boolean, embPrivate?: boolean) => {
      const x = new ModelRegistry(file(embPrivate));
      x.register(cloud("dpa", true), ["private"]);
      x.register(local("gpu", gpuUp), ["private"]);
      return x;
    };
    expect(trusted(true, true).searchFor("private").embeddings).toBeNull();
    expect(trusted(true, true).describe().find((x) => x.alias === "private")!.search!.embeddings).toMatchObject({ trustedPrivate: true, used: false });
    expect(trusted(false, true).searchFor("private").embeddings?.id).toBe("emb");
    expect(trusted(false, true).describe().find((x) => x.alias === "private")!.search!.embeddings).toMatchObject({ trustedPrivate: true, used: true });
    expect(trusted(false).searchFor("private").embeddings).toBeNull();
  });
});

describe("model order", () => {
  const registry = () => {
    const r = new ModelRegistry(quotesOnly());
    r.register(local("office"), ["standard", "private"]);
    r.register(cloud("nokey", false, false), ["standard"]);
    return r;
  };

  it("counts only models that can answer now", () => {
    const r = registry();
    expect(ids(r, "standard")).toEqual(["nokey", "office", "extractive"]);
    // A model without its key, or the quotes-only mode, is no model left.
    expect(r.orderProblem("standard", { order: [], unused: ["office"] })).toBe("no_model_left");
    expect(r.orderProblem("private", { order: [], unused: ["office"] })).toBe("no_model_left");
    expect(r.orderProblem("standard", { order: [], unused: ["nokey"] })).toBeNull();
    // An alias with quotes only anyway: nothing to keep.
    const q = new ModelRegistry(quotesOnly());
    q.register(cloud("nokey", false, false), ["fast"]);
    expect(q.orderProblem("fast", { order: [], unused: ["nokey"] })).toBeNull();
  });

  it("goes back to the usual order while a saved one leaves no model that can answer, and says so", () => {
    const r = registry();
    r.setTenantOrders("t", { standard: { order: [], unused: ["office"] } });
    const t = r.forTenant("t");
    expect(t.firstAvailable("standard")!.id).toBe("office");
    expect(t.aliasProblems(["standard"])).toEqual([{ alias: "standard", code: "model_order_ignored" }]);
    expect(t.describe().find((x) => x.alias === "standard")).toMatchObject({ ordered: true, unused: [], problems: [{ code: "model_order_ignored" }] });
    // Once the key is there, the order applies again.
    r.register(cloud("nokey"), []);
    expect(t.firstAvailable("standard")!.id).toBe("nokey");
    expect(t.aliasProblems(["standard"])).toEqual([]);
  });
});

describe("topic analysis", () => {
  const q = (text: string, privacy: QuestionStat["privacy"]): QuestionStat => ({ text, count: 1, conversations: new Set(["c"]), unanswered: 0, downvoted: 0, handoffs: 0, privacy });

  it("sends a private assistant's questions only to a model that may get them", () => {
    const r = new ModelRegistry(quotesOnly());
    r.register(cloud("cloud"), ["fast", "standard"]);
    const both = [q("refund", "external"), q("my tax code", "network")];
    // No model may see the private question: it is left out, and said so.
    expect(analysisPlan(r, both, ["standard", "private"])).toMatchObject({ alias: "fast", leftOut: 1, questions: [{ text: "refund" }], others: [{ text: "my tax code" }] });
    // A model on this network serves private: it analyses them all.
    r.register(local("gpu"), ["private"]);
    expect(analysisPlan(r, both, ["standard", "private"])).toMatchObject({ alias: "private", leftOut: 0 });
    // Only public questions: fast, as before.
    expect(analysisPlan(r, [q("refund", "external")], ["standard"])).toMatchObject({ alias: "fast", leftOut: 0 });
    // No language model at all: keywords, here.
    expect(analysisPlan(new ModelRegistry(quotesOnly()), both, ["private"])).toMatchObject({ alias: null, leftOut: 0 });
    // Asked while a trusted model answered private: a trusted fast model may see them, not the others.
    const t = new ModelRegistry(quotesOnly());
    t.register(cloud("dpa-fast", true), ["fast"]);
    expect(analysisPlan(t, [q("a", "trusted"), q("b", "network")], [])).toMatchObject({ alias: "fast", leftOut: 1, others: [{ text: "b" }] });
    // The private alias by the same rule: its trusted model may see the trusted question, not the other.
    t.register(cloud("dpa", true), ["private"]);
    expect(analysisPlan(t, [q("a", "trusted"), q("b", "network")], ["private"])).toMatchObject({ leftOut: 1, others: [{ text: "b" }] });
  });

  it("plans for private by the rule its calls keep: the questions it carries reach its model", async () => {
    // Private answered only by a trusted model; one question was asked while a model on this network answered it.
    const r = new ModelRegistry({ deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"] } });
    r.register(cloud("cloud"), ["standard"]);
    const dpa = cloud("dpa", true);
    r.register(dpa, ["private"]);
    const questions = [q("refund", "external"), q("refund date", "external"), q("my case", "trusted"), q("my tax code", "network")];
    const plan = analysisPlan(r, questions, ["standard", "private"]);
    expect(plan).toMatchObject({ alias: "private", leftOut: 1, others: [{ text: "my tax code" }] });
    // The analysis keeps each call within the strictest question it carries (topics.ts): the trusted model still gets them.
    await groupWithModel(r.callsWithin("trusted"), plan.alias!, plan.questions);
    expect(dpa.calls).toBe(1);
    // A model it cannot call carries nothing: here one on this network (its name resolves to a metadata address).
    r.register(Object.assign(local("lan"), { refusedAddress: "address" as const }), ["private"]);
    expect(analysisPlan(r, questions, ["standard", "private"])).toMatchObject({ alias: "private", leftOut: 1, others: [{ text: "my tax code" }] });
  });

  it("keeps a question private when its run or its assistant is private, or the assistant is gone", async () => {
    const r = new ModelRegistry(quotesOnly());
    r.register(local("gpu"), ["private"]);
    r.register(cloud("cloud"), ["fast", "standard"]);
    const row = (question: string, model_alias: string | null, run_alias: string) => ({ question, conversation_id: "c", model_alias, run_alias, redact_pii: false, unanswered: false, downvoted: false, handoff: false });
    const rows = [row("a", "standard", "private"), row("b", "private", "standard"), row("c", null, "standard"), row("d", "standard", "standard")];
    const sql = (() => Promise.resolve(rows)) as unknown as Sql;
    const report = { tenant_id: "t", assistant_id: null, period_from: new Date(), period_to: new Date() } as unknown as Parameters<typeof collectQuestions>[1];
    const { questions, aliases } = await collectQuestions(sql, report, r);
    expect(Object.fromEntries(questions.map((x) => [x.text, x.privacy]))).toEqual({ a: "network", b: "network", c: "network", d: "external" });
    expect(aliases.sort()).toEqual(["private", "standard"]);
  });

  it("leaves the words of private topics out of the digest webhook, and keeps their counts", () => {
    const pub = topicOf("Refunds", [q("refund please", "external")]);
    const priv = topicOf("Tax code", [q("my tax code is X", "network"), q("tax code?", "external")]);
    expect([pub.private, priv.private, topicOf("T", [q("a", "trusted")]).private]).toEqual([undefined, true, true]);
    const suggestion = { action: "write" as const, title: "Tax code help", outline: ["tax"] };
    const report = { id: "r", period_from: new Date(0), period_to: new Date(0), days: 7, summary: null, topics: [pub, { ...priv, suggestion }] };
    const body = digestPayload(report as unknown as Parameters<typeof digestPayload>[0], "https://x.example");
    expect(body.topics).toEqual([
      { name: "Refunds", questions: 1, problemRate: 0, examples: ["refund please"], suggestion: null },
      { name: "", questions: 2, problemRate: 0, examples: [], suggestion: null, private: true },
    ]);
    expect(JSON.stringify(body)).not.toMatch(/tax/i);
  });
});

describe("allowed sites with a wildcard", () => {
  it("refuses bad ports and labels", () => {
    for (const bad of ["https://*.example.com:0", "https://*.example.com:99999", "https://*.-example.com", "https://*.example-.com", "https://*.ex_ample.com", "https://example.com:99999"]) {
      expect(Origin.safeParse(bad).success, bad).toBe(false);
    }
    expect(Origin.parse("https://*.example.com:8443")).toBe("https://*.example.com:8443");
    expect(Origin.parse("HTTPS://*.Example.COM:443/")).toBe("https://*.example.com");
    expect(wildcardOrigin("https://*.xn--bcher-kva.de")).toEqual({ scheme: "https://", suffix: "xn--bcher-kva.de", port: "" });
  });

  it("lets nothing in through a wildcard on a public suffix", () => {
    for (const e of ["https://*.co.uk", "https://*.github.io", "https://*.roma.it", "http://*.s3.amazonaws.com"]) {
      expect(publicSuffixWildcard(e), e).toBe(true);
    }
    for (const e of ["https://*.example.com", "https://*.example.co.uk", "https://*.comune.roma.it", "https://*.intranet.local", "*", "https://example.com"]) {
      expect(publicSuffixWildcard(e), e).toBe(false);
    }
    expect(isOriginAllowed("https://evil.co.uk", ["https://*.co.uk"])).toBe(false);
    expect(isOriginAllowed("https://someone.github.io", ["https://*.github.io"])).toBe(false);
    expect(isOriginAllowed("https://shop.example.co.uk", ["https://*.example.co.uk"])).toBe(true);
    // Nor through a public suffix below the wildcard: anyone can own a bucket there.
    expect(isOriginAllowed("https://bucket.s3.amazonaws.com", ["https://*.amazonaws.com"])).toBe(false);
    expect(isOriginAllowed("https://a.b.example.com", ["https://*.example.com"])).toBe(true);
  });

  it("shows a stored one, and the private alias problems, as alerts", () => {
    const period = { from: "", to: "", answers: 0, failed: 0, inputTokens: 0, outputTokens: 0, failovers: 0, helperFailovers: 0, extractiveNoModel: 0, extractiveBudget: 0, byKind: { cloud: 0, local: 0, extractive: 0, other: 0 }, p50FirstTokenMs: null, p95FirstTokenMs: null, cost: null };
    const cfg = loadConfig({ SECRET_KEY: "test-secret-key-0123456789abcdefghijkl" });
    const alerts = capacityAlerts(
      {
        current: period,
        previous: period,
        fallbacks: 0,
        topFailure: null,
        budgets: [],
        storage: { attachmentBytes: 0, attachmentCap: null, sources: 0, documents: 0, chunks: 0 },
        failedSources: [],
        aliasProblems: [
          { alias: "private", code: "private_alias_missing" },
          { alias: "standard", code: "model_order_ignored" },
          { alias: "support", code: "alias_missing", assistants: ["Desk", "Help"] },
          { alias: "private", code: "private_outside_only" },
          { alias: "private", code: "private_outside_first" },
          { alias: "private", code: "private_model_dropped", deployment: "mdl_1", connected: true },
          { alias: "private", code: "private_model_dropped", deployment: "ollama" },
          { alias: "standard", code: "model_unreachable", deployment: "mdl_2", name: "Office" },
          { alias: "private", code: "model_unreachable", deployment: "mdl_2", name: "Office" },
          { alias: "fast", code: "model_unreachable", deployment: "mdl_3", name: "Meta", fix: "address" },
        ],
        publicSuffixOrigins: [{ widgetId: "wid_1", widgetName: "Site", entry: "https://*.co.uk" }],
      },
      capacityThresholds(cfg),
    );
    expect(alerts.map((a) => [a.code, a.severity])).toEqual([
      ["private_alias_missing", "critical"],
      ["alias_missing", "critical"],
      ["model_unreachable", "warning"],
      ["model_unreachable", "warning"],
      ["private_model_dropped", "warning"],
      ["private_model_dropped", "warning"],
      ["private_outside_only", "warning"],
      ["private_outside_first", "warning"],
      ["model_order_ignored", "warning"],
      ["origin_public_suffix", "warning"],
    ]);
    expect(alerts[1]).toMatchObject({ params: { alias: "support", assistants: "Desk, Help", count: 2 }, target: { type: "alias", id: "support" } });
    // Who can fix it: the admin for a console connection, whoever manages the server otherwise.
    // One alert per connection this server may not call, by its name.
    expect(alerts[2]).toMatchObject({ params: { deployment: "Meta", fix: "address" }, target: { type: "deployment", id: "mdl_3", name: "Meta" } });
    expect(alerts[3]).toMatchObject({ params: { deployment: "Office", fix: "outbound" }, target: { type: "deployment", id: "mdl_2", name: "Office" } });
    expect(alerts.slice(4, 6).map((a) => [a.target?.id, a.params.source])).toEqual([
      ["mdl_1", "console"],
      ["ollama", "server"],
    ]);
    expect(alerts[6]).toMatchObject({ params: { alias: "private" }, target: { type: "alias", id: "private" } });
    expect(alerts[7]).toMatchObject({ params: { alias: "private" }, target: { type: "alias", id: "private" } });
    expect(alerts[9]).toMatchObject({ params: { widget: "Site", entry: "https://*.co.uk" }, target: { type: "widget", id: "wid_1" } });
  });
});

describe("console", () => {
  it("adds https:// to lines with a wildcard too, as the help says", async () => {
    // @ts-expect-error plain browser module without types
    const { siteOrigin } = await import("../static/admin/lib/addresses.js");
    expect(siteOrigin("*.example.com")).toBe("https://*.example.com");
    expect(siteOrigin("*.example.com/")).toBe("https://*.example.com");
    expect(siteOrigin("*.example.com/help")).toBe("https://*.example.com");
    expect(siteOrigin("http://*.example.com:8080")).toBe("http://*.example.com:8080");
    expect(siteOrigin("*")).toBe("*");
    expect(siteOrigin("www.example.com/help")).toBe("https://www.example.com");
    expect(siteOrigin("not a site")).toBe("not a site");
  });

  it("asks the server where a model server is, with no address rules of its own", () => {
    // The server's answer is checked over the shared table in models.test.ts.
    const read = (...p: string[]) => readFileSync(join(import.meta.dirname, "..", "static", "admin", ...p), "utf8");
    expect(read("views", "models.js")).toContain("/model-connections/location?");
    for (const source of [read("views", "models.js"), read("lib", "addresses.js")]) expect(source).not.toMatch(/looksLocal|isLocal|isPrivate/);
  });

  it("names the model in each Use for this alias box", () => {
    const source = readFileSync(join(import.meta.dirname, "..", "static", "admin", "views", "models.js"), "utf8");
    const box = /type: "checkbox",\s+checked: on,[\s\S]*?"data-focus"/.exec(source)?.[0] ?? "";
    expect(box).toContain('"aria-label": tx("Use {0} for this alias", name(d))');
  });

  it("shows the overview in UTC when the server does not know the browser's time zone", () => {
    // Checked in a real browser too (a refused zone, before and after); this keeps the fallback in place.
    const source = readFileSync(join(import.meta.dirname, "..", "static", "admin", "views", "overview.js"), "utf8");
    expect(source).toContain('(d) => d.reason === "time_zone"');
    expect(source).toContain('await load(zone).catch((err) => (unknownZone(err) ? load("UTC") : Promise.reject(err)))');
  });

  it("tells the admin to ask whoever manages the server when a server deployment is left out of private", () => {
    const source = readFileSync(join(import.meta.dirname, "..", "static", "admin", "views", "overview.js"), "utf8");
    expect(source).toMatch(/p\.source === "server"\s*\?\s*tx\("It is set in the server's configuration: ask whoever manages the server/);
  });

  it("gives every helper call of a run the models within the assistant's limit", () => {
    // The calls that come later in a run are tested above and in privateAlias.test.ts; these keep the others in step.
    const read = (...p: string[]) => readFileSync(join(import.meta.dirname, "..", "src", ...p), "utf8");
    const executor = read("runs", "executor.ts");
    expect(executor).toContain("const helpers = helperModels(models, a.model_alias, aux);");
    expect(executor).toMatch(/\{ models: helpers, log: this\.log \},\s*\{ alias: aux, question: visitor\.question/);
    expect(executor).toContain("contextualQuery(helpers, { alias: aux,");
    const answer = read("runs", "answer.ts");
    expect(answer).toContain("const helpers = helperModels(deps.models, a.model_alias, aux);");
    expect(answer).toContain("checkQuestion({ ...deps, models: helpers }, { alias: aux,");
    expect(answer).toContain("contextualQuery(helpers, { alias: aux,");
    expect(read("insights", "topics.ts")).toContain("await groupWithModel(calls, aux, questions)");
  });

  it("marks the models this server cannot call on the AI models page, and says what helps", () => {
    const source = readFileSync(join(import.meta.dirname, "..", "static", "admin", "views", "models.js"), "utf8");
    expect(source).toContain('cut.has(d.id) ? h("span", { class: "badge warn", text: tx("cannot be called") }) : null');
    expect(source).toContain('refused.some((p) => p.fix !== "address")');
    expect(source).toContain('refused.some((p) => p.fix === "address")');
    expect(source).toContain("const answering = used.filter((d) => d.available && !cut.has(d.id));");
    // Only the last model that can answer is kept; one that cannot be called may always be left out.
    expect(source).toContain("const alone = on && answering.length === 1 && answering[0] === d;");
    // The overview gives the fix that helps: another address, or the server's setting.
    const overview = readFileSync(join(import.meta.dirname, "..", "static", "admin", "views", "overview.js"), "utf8");
    expect(overview).toMatch(/p\.fix === "address"\s*\?\s*tx\("This server never calls this address/);
  });

  it("says where an assistant's alias is chosen that only private keeps helpers and search on the network", () => {
    const source = readFileSync(join(import.meta.dirname, "..", "static", "admin", "views", "assistants.js"), "utf8");
    expect(source).toMatch(/field\(tx\("Model alias"\), f\.modelAlias, tx\("Only \\"private\\" also keeps helper tasks and search on your network\."\)\)/);
  });
});
