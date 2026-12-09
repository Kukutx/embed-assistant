/**
 * Deployment checks without a database: the startup configuration check, models.json errors,
 * model time limits for local servers, client addresses for per-IP limits, the TRUST_PROXY
 * warning, recency questions, evaluation time limits and the database of the compose files.
 */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { configWarnings, evalLimits, loadConfig } from "../src/config.js";
import { timeoutError } from "../src/evals/evals.js";
import type { AppEnv, Services } from "../src/http/env.js";
import { clientAddress, ipLimitKey, PRIVATE_PEER_WARN_MS, requestContext } from "../src/http/middleware.js";
import { recencyIntent, recencySources, versionAtLeast } from "../src/knowledge/retrieve.js";
import { metrics } from "../src/lib/metrics.js";
import { defaultModelsFile, loadModelsFile, readModelsFile } from "../src/models/registry.js";

const BASE = { SECRET_KEY: "test-secret-key-0123456789abcdefghijkl" };
const dir = mkdtempSync(join(tmpdir(), "ea-models-"));
const modelsFile = (name: string, body: unknown) => {
  const p = join(dir, name);
  writeFileSync(p, typeof body === "string" ? body : JSON.stringify(body));
  return p;
};
const valid = {
  deployments: [
    { id: "claude", provider: "anthropic", model: "claude-opus-5-5", apiKey: "${TEST_ANTHROPIC_KEY}" },
    { id: "local", provider: "openai-compatible", model: "qwen", baseUrl: "http://vllm:8000/v1", requiresKey: false },
    { id: "extractive", provider: "builtin-extractive" },
  ],
  aliases: { standard: ["claude", "local", "extractive"] },
};

describe("startup configuration check", () => {
  it("refuses embeddings or a reranker configured by halves", () => {
    expect(() => loadConfig({ ...BASE, EMBEDDINGS_BASE_URL: "http://emb:8080/v1" })).toThrow(/EMBEDDINGS_BASE_URL is set but EMBEDDINGS_MODEL is not/);
    expect(() => loadConfig({ ...BASE, EMBEDDINGS_MODEL: "bge-m3" })).toThrow(/EMBEDDINGS_MODEL is set but EMBEDDINGS_BASE_URL is not/);
    expect(() => loadConfig({ ...BASE, RERANK_BASE_URL: "http://rr:8080" })).toThrow(/RERANK_MODEL/);
    // Empty values count as unset.
    expect(() => loadConfig({ ...BASE, EMBEDDINGS_BASE_URL: "http://emb:8080/v1", EMBEDDINGS_MODEL: " " })).toThrow(/EMBEDDINGS_MODEL is not/);
    expect(loadConfig({ ...BASE, EMBEDDINGS_BASE_URL: "http://emb:8080/v1", EMBEDDINGS_MODEL: "bge-m3" }).EMBEDDINGS_MODEL).toBe("bge-m3");
    const cfg = loadConfig({ ...BASE, EMBEDDINGS_API_KEY: "k" });
    expect(configWarnings(cfg)).toEqual([expect.stringMatching(/EMBEDDINGS_API_KEY is set without EMBEDDINGS_BASE_URL/)]);
  });

  it("warns about a local or plain-http PUBLIC_BASE_URL in production only", () => {
    expect(configWarnings(loadConfig({ ...BASE, NODE_ENV: "production" }))).toEqual([expect.stringMatching(/PUBLIC_BASE_URL is http:\/\/localhost:8787 in production/)]);
    expect(configWarnings(loadConfig({ ...BASE, NODE_ENV: "production", PUBLIC_BASE_URL: "http://assistant.comune.example" }))).toEqual([expect.stringMatching(/uses http in production/)]);
    expect(configWarnings(loadConfig({ ...BASE, NODE_ENV: "production", PUBLIC_BASE_URL: "https://assistant.comune.example" }))).toEqual([]);
    expect(configWarnings(loadConfig(BASE))).toEqual([]);
    expect(configWarnings(loadConfig({ ...BASE, TRUST_PROXY_HOPS: "2" }))).toEqual([expect.stringMatching(/TRUST_PROXY is off/)]);
  });

  it("names the file and the field of a broken models.json", () => {
    const err = (p: string, env: NodeJS.ProcessEnv = {}) => {
      try {
        readModelsFile(p, env);
        return "";
      } catch (e) {
        return (e as Error).message;
      }
    };
    expect(() => loadConfig({ ...BASE, MODELS_CONFIG: join(dir, "nope.json") })).toThrow(/nope\.json\): cannot read the file/);
    expect(() => loadConfig({ ...BASE, MODELS_CONFIG: modelsFile("bad.json", "{ deployments: [") })).toThrow(/bad\.json\): not valid JSON/);

    const wrong = modelsFile("wrong.json", {
      deployments: [
        { id: "local", provider: "openai-compatible", model: "qwen" },
        { id: "local", provider: "openai-compatible", model: "qwen", baseUrl: "vllm:8000" },
      ],
      aliases: { standard: ["local", "missing"] },
    });
    expect(err(wrong)).toMatch(/deployments\[0\]\.baseUrl: /);
    const dup = modelsFile("dup.json", { ...valid, deployments: [...valid.deployments, { id: "local", provider: "openai-compatible", model: "x", baseUrl: "vllm:8000" }], aliases: { standard: ["local", "missing"] } });
    const msg = err(dup, { TEST_ANTHROPIC_KEY: "k" });
    expect(msg).toMatch(/deployments\[3\]\.id: "local" is used by another deployment/);
    expect(msg).toMatch(/deployments\[3\]\.baseUrl: "vllm:8000" is not an http\(s\) address/);
    expect(msg).toMatch(/aliases\.standard\[1\]: no deployment has the id "missing"/);
    expect(msg).toMatch(/dup\.json/);
  });

  it("warns about an unset ${VAR} in an apiKey, and refuses one elsewhere", () => {
    const p = modelsFile("valid.json", valid);
    const r = readModelsFile(p, {});
    expect(r.warnings).toEqual([expect.stringMatching(/deployments\[0\]\.apiKey uses \$\{TEST_ANTHROPIC_KEY\}, which is not set/)]);
    expect(r.file.deployments).toHaveLength(3);
    expect(readModelsFile(p, { TEST_ANTHROPIC_KEY: "k" }).warnings).toEqual([]);
    const url = modelsFile("url.json", { ...valid, deployments: [{ id: "local", provider: "openai-compatible", model: "qwen", baseUrl: "${TEST_VLLM_URL}" }], aliases: { standard: ["local"] } });
    expect(() => readModelsFile(url, {})).toThrow(/deployments\[0\]\.baseUrl uses \$\{TEST_VLLM_URL\}, which is not set/);
    expect(() => loadModelsFile(loadConfig(BASE), {})).not.toThrow();
  });

  it("drops a whole apiKey when any part of it is unset, and keeps one fully set", () => {
    const p = modelsFile("compound.json", { ...valid, deployments: [{ ...valid.deployments[0], apiKey: "sk-${TEST_KEY_A}-${TEST_KEY_B}" }, ...valid.deployments.slice(1)] });
    const partial = readModelsFile(p, { TEST_KEY_A: "a" });
    expect(partial.warnings).toEqual([expect.stringMatching(/deployments\[0\]\.apiKey uses \$\{TEST_KEY_B\}, which is not set/)]);
    expect(partial.file.deployments[0]).toMatchObject({ apiKey: "" });
    expect(readModelsFile(p, { TEST_KEY_A: "a", TEST_KEY_B: "b" }).file.deployments[0]).toMatchObject({ apiKey: "sk-a-b" });
    // A deployment without a key keeps working.
    expect(partial.file.deployments[1]).not.toHaveProperty("apiKey");
  });

  it("keeps RUN_REAPER_STALE_MS above a few heartbeats", () => {
    expect(() => loadConfig({ ...BASE, RUN_REAPER_STALE_MS: "1000" })).toThrow(/RUN_REAPER_STALE_MS/);
    expect(() => loadConfig({ ...BASE, RUN_REAPER_STALE_MS: "5999" })).toThrow(/RUN_REAPER_STALE_MS/);
    expect(loadConfig({ ...BASE, RUN_REAPER_STALE_MS: "6000" }).RUN_REAPER_STALE_MS).toBe(6000);
  });

  it("warns that provider variables are ignored with MODELS_CONFIG, unless the file reads them", () => {
    const p = modelsFile("valid2.json", valid);
    const cfg = loadConfig({ ...BASE, MODELS_CONFIG: p, TEST_ANTHROPIC_KEY: "k", OLLAMA_BASE_URL: "http://ollama:11434", EMBEDDINGS_BASE_URL: "http://emb/v1" });
    expect(configWarnings(cfg)).toEqual([expect.stringMatching(/MODELS_CONFIG is set, so OLLAMA_BASE_URL, EMBEDDINGS_BASE_URL are ignored/)]);
    // A variable the file uses through ${VAR} is fine.
    const used = loadConfig({ ...BASE, MODELS_CONFIG: p, TEST_ANTHROPIC_KEY: "k", ANTHROPIC_API_KEY: "k" });
    expect(configWarnings(used).join()).toMatch(/ANTHROPIC_API_KEY/);
    const reads = modelsFile("reads.json", { ...valid, deployments: [{ ...valid.deployments[0], apiKey: "${ANTHROPIC_API_KEY}" }, valid.deployments[2]], aliases: { standard: ["claude", "extractive"] } });
    expect(configWarnings(loadConfig({ ...BASE, MODELS_CONFIG: reads, ANTHROPIC_API_KEY: "k" }))).toEqual([]);
  });

  it("adds the reaper, upload, evaluation and job settings with their defaults", () => {
    const cfg = loadConfig(BASE);
    expect(cfg).toMatchObject({ RUN_REAPER_STALE_MS: 12_000, RUN_REAPER_INTERVAL_MS: 5_000, UPLOAD_STORAGE_PER_TENANT: 0, EVAL_CONCURRENCY: 4, EVAL_CASE_TIMEOUT_MS: 90_000, RETRIEVAL_HNSW_EF_SEARCH: 100, RETRIEVAL_HNSW_ITERATIVE_SCAN: "relaxed_order", JOB_MAX_RUN_MS: 21_600_000 });
    expect(() => loadConfig({ ...BASE, JOB_MAX_RUN_MS: "59999" })).toThrow(/JOB_MAX_RUN_MS/);
    // A timer waits about 24 days at most: longer would fire at once.
    expect(() => loadConfig({ ...BASE, JOB_MAX_RUN_MS: String(7 * 24 * 3_600_000 + 1) })).toThrow(/JOB_MAX_RUN_MS/);
    expect(cfg.MODEL_FIRST_TOKEN_TIMEOUT_MS).toBeUndefined();
    expect(evalLimits({ EVAL_CONCURRENCY: "1", EVAL_CASE_TIMEOUT_MS: "300000" })).toEqual({ EVAL_CONCURRENCY: 1, EVAL_CASE_TIMEOUT_MS: 300_000 });
    expect(evalLimits({ EVAL_CONCURRENCY: "0" })).toEqual({ EVAL_CONCURRENCY: 4, EVAL_CASE_TIMEOUT_MS: 90_000 });
    expect(() => loadConfig({ ...BASE, EVAL_CONCURRENCY: "0" })).toThrow(/EVAL_CONCURRENCY/);
  });
});

describe("first-token time limit of local models", () => {
  const ollama = (env: Record<string, string>) => loadModelsFile(loadConfig({ ...BASE, OLLAMA_BASE_URL: "http://ollama:11434", ...env }), {}).deployments.find((d) => d.id === "ollama")!;

  it("waits as long as the whole answer for Ollama, unless set explicitly", () => {
    expect(ollama({})).toMatchObject({ timeoutMs: 120_000, firstTokenTimeoutMs: 120_000 });
    expect(ollama({ OLLAMA_TIMEOUT_MS: "240000" })).toMatchObject({ timeoutMs: 240_000, firstTokenTimeoutMs: 240_000 });
    expect(ollama({ MODEL_FIRST_TOKEN_TIMEOUT_MS: "30000" })).toMatchObject({ firstTokenTimeoutMs: 30_000 });
  });

  it("keeps 60 seconds for hosted models", () => {
    const file = loadModelsFile(loadConfig({ ...BASE, OPENAI_API_KEY: "k", ANTHROPIC_API_KEY: "k" }), {});
    for (const d of file.deployments) if (d.provider !== "builtin-extractive") expect(d.firstTokenTimeoutMs).toBe(60_000);
    expect(defaultModelsFile(loadConfig(BASE)).deployments.map((d) => d.id)).toEqual(["extractive"]);
  });
});

describe("client addresses and per-IP keys", () => {
  it("unwraps IPv4-mapped addresses and groups IPv6 by /64", () => {
    expect(clientAddress("::ffff:203.0.113.5")).toBe("203.0.113.5");
    expect(clientAddress("::FFFF:cb00:7105")).toBe("203.0.113.5");
    expect(clientAddress("2001:DB8:1:2::abcd")).toBe("2001:db8:1:2::abcd");
    expect(clientAddress("[2001:db8::1]:443")).toBe("2001:db8::1");
    expect(clientAddress("198.51.100.7:51234")).toBe("198.51.100.7");
    expect(clientAddress("fe80::1%eth0")).toBe("fe80::1");
    expect(clientAddress("unknown")).toBe("unknown");

    expect(ipLimitKey("203.0.113.5")).toBe("203.0.113.5");
    const key = ipLimitKey("2001:db8:1:2::abcd");
    expect(key).toBe("2001:db8:1:2::/64");
    // Every address of the /64 shares the key; the next /64 does not.
    expect(ipLimitKey("2001:0db8:0001:0002:ffff:ffff:ffff:fffe")).toBe(key);
    expect(ipLimitKey("2001:db8:1:2:1:2:3:4")).toBe(key);
    expect(ipLimitKey("2001:db8:1:3::abcd")).not.toBe(key);
    expect(ipLimitKey("::1")).toBe("0:0:0:0::/64");
    expect(ipLimitKey("unknown")).toBe("unknown");
  });

  const app = (cfg: Record<string, unknown>, log = { warn: vi.fn(), info: vi.fn() }) => {
    const s = { cfg: { TRUST_PROXY: false, TRUST_PROXY_HOPS: 1, NODE_ENV: "production", ...cfg }, log } as unknown as Services;
    const a = new Hono<AppEnv>();
    a.use("*", requestContext(s));
    a.get("*", (c) => c.json({ key: c.get("clientIp"), address: c.get("clientAddress") }));
    const call = async (peer: string, path = "/v1/x", headers: Record<string, string> = {}) =>
      (await a.request(path, { headers }, { incoming: { socket: { remoteAddress: peer, remotePort: 1, remoteFamily: peer.includes(":") ? "IPv6" : "IPv4" } } })).json() as Promise<{ key: string; address: string }>;
    return { call, log };
  };

  it("uses the /64 key for limits and the full address for logs", async () => {
    const { call } = app({});
    expect(await call("2001:db8:1:2::abcd")).toEqual({ key: "2001:db8:1:2::/64", address: "2001:db8:1:2::abcd" });
    expect(await call("::ffff:203.0.113.5")).toEqual({ key: "203.0.113.5", address: "203.0.113.5" });
    // Behind trusted proxies, the forwarded address is normalised the same way.
    const proxied = app({ TRUST_PROXY: true });
    expect(await proxied.call("10.0.0.2", "/v1/x", { "x-forwarded-for": "2001:db8:9:9::1, 10.0.0.1" })).toEqual({ key: "10.0.0.1", address: "10.0.0.1" });
    expect(await proxied.call("10.0.0.2", "/v1/x", { "x-forwarded-for": "2001:db8:9:9::1" })).toEqual({ key: "2001:db8:9:9::/64", address: "2001:db8:9:9::1" });
  });

  it("warns every ten minutes in production while visitors arrive from a private or loopback peer", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { call, log } = app({});
      const before = metrics.render().match(/ea_private_peer_requests_total (\d+)/)?.[1] ?? "0";
      await call("10.1.2.3");
      await call("127.0.0.1");
      expect(log.warn).toHaveBeenCalledTimes(1);
      expect(String(log.warn.mock.calls[0]![1])).toMatch(/set TRUST_PROXY=true/);
      vi.setSystemTime(Date.now() + PRIVATE_PEER_WARN_MS);
      await call("::1");
      expect(log.warn).toHaveBeenCalledTimes(2);
      expect(Number(metrics.render().match(/ea_private_peer_requests_total (\d+)/)?.[1])).toBe(Number(before) + 3);
      // Health checks, public peers, TRUST_PROXY and development stay quiet.
      vi.setSystemTime(Date.now() + PRIVATE_PEER_WARN_MS);
      await call("127.0.0.1", "/readyz");
      await call("8.8.8.8");
      expect(log.warn).toHaveBeenCalledTimes(2);
      const trusted = app({ TRUST_PROXY: true });
      await trusted.call("10.1.2.3");
      const dev = app({ NODE_ENV: "development" });
      await dev.call("10.1.2.3");
      expect(trusted.log.warn).not.toHaveBeenCalled();
      expect(dev.log.warn).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("compose files", () => {
  it.each(["docker-compose.yml", "deploy/single-server/docker-compose.yml"])("give the database room in /dev/shm to build the vector index in parallel (%s)", (file) => {
    const text = readFileSync(new URL(`../../../${file}`, import.meta.url), "utf8");
    // The db service: from its name to the next service.
    const db = /^ {2}db:\r?\n((?: {4}.*\r?\n|[ \t]*\r?\n)*)/m.exec(text)?.[1] ?? "";
    expect(db).toContain("image: ${POSTGRES_IMAGE:-");
    // Docker's default is 64 MB: a parallel build takes about maintenance_work_mem (64 MB by default) and more.
    expect(db).toMatch(/^ {4}shm_size: 256mb$/m);
  });
});

describe("recency questions", () => {
  it("recognises asking for the newest items in the supported languages", () => {
    for (const q of [
      "Quali sono le ultime notizie del Comune?",
      "Novità sui servizi?",
      "What are the latest news?",
      "Any recent announcements",
      "What's new?",
      "Was sind die neuesten Nachrichten?",
      "¿Cuáles son las últimas noticias?",
      "Quelles sont les dernières actualités ?",
      "最新消息是什么？",
    ]) expect(recencyIntent(q), q).toBe(true);
    for (const q of ["Come rinnovo la carta d'identità?", "How do I apply for a new passport?", "Orari dell'ufficio anagrafe", "Ultimately, what is the fee?"]) {
      expect(recencyIntent(q), q).toBe(false);
    }
  });

  it("takes the newest items from the source that holds the best dated matches", () => {
    const m = (document_id: string, source_id: string, published_at: string | null, score: number) => ({ c: { document_id, source_id, published_at }, score });
    const before = "2026-12-06";
    // News holds most of the best matches; one services page matches too.
    expect(recencySources([m("n1", "news", "2025-03-01", 0.03), m("s1", "services", "2026-06-01", 0.03), m("n2", "news", "2024-01-01", 0.02)], before)).toEqual(["news"]);
    // Undated matches (offices) and future ones (events) say nothing about "the latest"; a document counts once.
    expect(
      recencySources([m("o1", "offices", null, 0.05), m("e1", "events", "2027-01-01", 0.05), m("e2", "events", "2027-02-01", 0.05), m("s1", "services", "2026-06-01", 0.02), m("s1", "services", "2026-06-01", 0.02), m("n1", "news", "2026-01-15", 0.03)], before),
    ).toEqual(["news"]);
    // Only the best eight documents count.
    const many = Array.from({ length: 8 }, (_, i) => m(`s${i}`, "services", "2026-06-01", 0.02));
    expect(recencySources([...many, m("n1", "news", "2026-01-15", 0.01), m("n2", "news", "2026-01-14", 0.01), m("n3", "news", "2026-01-13", 0.01)], before)).toEqual(["services"]);
    // A tie keeps both; no dated match: every source (null).
    expect(recencySources([m("a", "news", "2026-01-15", 0.02), m("b", "press", "2026-01-10", 0.02)], before)).toEqual(["news", "press"]);
    expect(recencySources([m("o1", "offices", null, 0.05)], before)).toBeNull();
    expect(recencySources([], before)).toBeNull();
  });

  it("compares pgvector versions", () => {
    expect(versionAtLeast("0.8.0", 0, 8)).toBe(true);
    expect(versionAtLeast("0.8.7", 0, 8)).toBe(true);
    expect(versionAtLeast("1.0.0", 0, 8)).toBe(true);
    expect(versionAtLeast("0.7.4", 0, 8)).toBe(false);
    expect(versionAtLeast(null, 0, 8)).toBe(false);
  });
});

describe("evaluation time limits", () => {
  it("says what ran out of time, and that the partial answer is kept", () => {
    expect(timeoutError(90_000, "")).toMatch(/^timed out after 90 s \(EVAL_CASE_TIMEOUT_MS\) before the model answered/);
    expect(timeoutError(90_000, "Il Comune è aperto")).toMatch(/the answer so far is kept/);
  });
});
