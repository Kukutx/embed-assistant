/** Vendor settings of the installation and the region of each model: defaults by address, the operator's setting, who may change them. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Role } from "@m-ai-a/protocol";
import { generateAdminKey } from "../src/auth/adminKey.js";
import { createLoginCode, createUser, redeemLoginCode } from "../src/auth/console.js";
import { loadConfig } from "../src/config.js";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createTenant, insertAdminKey } from "../src/db/store.js";
import { createApp } from "../src/http/app.js";
import type { Services } from "../src/http/env.js";
import { createLogger } from "../src/lib/log.js";
import { PLATFORM_OPERATOR, readVendor, writeVendor } from "../src/lib/vendor.js";
import { defaultModelsFile, ModelRegistry } from "../src/models/registry.js";
import { OpenAICompatibleChat } from "../src/models/openaiCompatible.js";
import { ENDPOINT_FAMILIES } from "../src/models/endpointRegions.js";
import { defaultRegion, regionOf } from "../src/models/region.js";
import { createServices } from "../src/services.js";

const SECRET = "test-secret-key-0123456789abcdefghijkl";
const DB = process.env.TEST_DATABASE_URL;

describe("default region by address", () => {
  const at = (baseUrl: string | null, provider = "openai-compatible", model?: string, country: string | null = null) => defaultRegion({ provider, baseUrl, model }, country);

  it("knows the public APIs of Anthropic and OpenAI; OpenAI's European address may process in Switzerland, so not known", () => {
    expect(at(null, "anthropic")).toBe("non_eu");
    expect(at("https://api.anthropic.com", "anthropic")).toBe("non_eu");
    expect(at("https://api.openai.com/v1")).toBe("non_eu");
    // Its data residency region is Europe (the EEA and Switzerland), not the EU: the admin confirms it by hand.
    expect(at("https://eu.api.openai.com/v1")).toBe("unknown");
    // Only the exact host: a look-alike is not OpenAI.
    expect(at("https://eu.api.openai.com.example.net/v1")).toBe("unknown");
    expect(at("https://api.openai.com.example.net/v1")).toBe("unknown");
  });

  it("reads AWS Bedrock regions, outside the EU for London and Zurich, and its inference profiles", () => {
    expect(at("https://bedrock-runtime.eu-central-1.amazonaws.com/openai/v1")).toBe("eu");
    expect(at("https://bedrock-runtime.eu-south-1.amazonaws.com/openai/v1")).toBe("eu");
    expect(at("https://bedrock-runtime.eu-west-2.amazonaws.com/openai/v1")).toBe("non_eu");
    expect(at("https://bedrock-runtime.eu-central-2.amazonaws.com/openai/v1")).toBe("non_eu");
    expect(at("https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1")).toBe("non_eu");
    expect(at("https://bedrock-runtime-fips.us-gov-west-1.amazonaws.com/openai/v1")).toBe("non_eu");
    // A region this version does not list yet.
    expect(at("https://bedrock-runtime.eu-east-9.amazonaws.com/openai/v1")).toBe("unknown");
    // A global or other-geography profile may leave the EU whatever the address; the eu. one stays.
    expect(at("https://bedrock-runtime.eu-central-1.amazonaws.com/openai/v1", "openai-compatible", "global.anthropic.claude-sonnet-4-5-v1:0")).toBe("non_eu");
    expect(at("https://bedrock-runtime.eu-central-1.amazonaws.com/openai/v1", "openai-compatible", "us.meta.llama3-3-70b-instruct-v1:0")).toBe("non_eu");
    expect(at("https://bedrock-runtime.eu-west-1.amazonaws.com/openai/v1", "openai-compatible", "eu.anthropic.claude-sonnet-4-5-v1:0")).toBe("eu");
    expect(at("https://bedrock-runtime.eu-west-1.amazonaws.com/openai/v1", "openai-compatible", "openai.gpt-oss-120b-1:0")).toBe("eu");
    // An EU profile cannot make an address outside the EU (London, Virginia) process in it.
    expect(at("https://bedrock-runtime.eu-west-2.amazonaws.com/openai/v1", "openai-compatible", "eu.anthropic.claude-sonnet-4-5-v1:0")).toBe("unknown");
    expect(at("https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1", "openai-compatible", "eu.anthropic.claude-sonnet-4-5-v1:0")).toBe("unknown");
    // An application inference profile may wrap a global or US profile: its id does not say where it routes.
    const app = "arn:aws:bedrock:eu-central-1:123456789012:application-inference-profile/a1b2c3d4e5f6";
    expect(at("https://bedrock-runtime.eu-central-1.amazonaws.com/anthropic", "anthropic", app)).toBe("unknown");
    expect(at("https://bedrock-runtime.eu-central-1.amazonaws.com/openai/v1", "openai-compatible", encodeURIComponent(app))).toBe("unknown");
    // From an address outside the EU it stays outside, whatever it wraps.
    expect(at("https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1", "openai-compatible", app.replaceAll("eu-central-1", "us-east-1"))).toBe("non_eu");
    // A prompt router may route to a cross-Region or global profile: from an EU address not known, from outside the EU outside.
    for (const router of ["arn:aws:bedrock:eu-central-1:123456789012:prompt-router/abcd1234", "arn:aws:bedrock:eu-central-1:aws:default-prompt-router/anthropic.claude:1"]) {
      expect(at("https://bedrock-runtime.eu-central-1.amazonaws.com/anthropic", "anthropic", router)).toBe("unknown");
      expect(at("https://bedrock-runtime.eu-central-1.amazonaws.com/openai/v1", "openai-compatible", encodeURIComponent(router))).toBe("unknown");
      expect(at("https://bedrock-runtime.eu-central-1.amazonaws.com/openai/v1", "openai-compatible", router.toUpperCase())).toBe("unknown");
      expect(at("https://bedrock-runtime.us-east-1.amazonaws.com/anthropic", "anthropic", router.replaceAll("eu-central-1", "us-east-1"))).toBe("non_eu");
    }
    // Bedrock's own endpoints, also through a VPC endpoint and on api.aws.
    expect(at("https://bedrock-mantle.eu-west-1.api.aws/v1")).toBe("eu");
    expect(at("https://bedrock-runtime.eu-north-1.api.aws/openai/v1")).toBe("eu");
    expect(at("https://vpce-0a1b2c3d4e5f67890-abcdefgh.bedrock-runtime.eu-central-1.vpce.amazonaws.com/openai/v1")).toBe("eu");
    expect(at("https://vpce-0a1b2c3d4e5f67890-abcdefgh.bedrock-runtime.us-east-1.vpce.amazonaws.com/openai/v1")).toBe("non_eu");
    // Another AWS service, or a host that only starts with "bedrock", may forward anywhere.
    expect(at("https://abc.execute-api.eu-central-1.amazonaws.com/v1")).toBe("unknown");
    expect(at("https://bedrock-gw-1234567890.eu-central-1.elb.amazonaws.com/v1")).toBe("unknown");
    expect(at("https://bedrock-agent-runtime.eu-central-1.amazonaws.com/v1")).toBe("unknown");
    expect(at("https://bedrock.eu-central-1.s3.us-east-1.amazonaws.com/v1")).toBe("unknown");
  });

  it("reads Google Vertex AI regions and its global endpoint", () => {
    expect(at("https://europe-west4-aiplatform.googleapis.com/v1/projects/p/locations/europe-west4/endpoints/openapi")).toBe("eu");
    expect(at("https://europe-west8-aiplatform.googleapis.com/v1/projects/p/locations/europe-west8/endpoints/openapi")).toBe("eu");
    expect(at("https://europe-west2-aiplatform.googleapis.com/v1/projects/p/locations/europe-west2/endpoints/openapi")).toBe("non_eu");
    // Zurich is outside the EU.
    expect(at("https://europe-west6-aiplatform.googleapis.com/v1/projects/p/locations/europe-west6/endpoints/openapi")).toBe("non_eu");
    expect(at("https://us-central1-aiplatform.googleapis.com/v1/projects/p/locations/us-central1/endpoints/openapi")).toBe("non_eu");
    expect(at("https://aiplatform.googleapis.com/v1/projects/p/locations/global/endpoints/openapi")).toBe("non_eu");
    expect(at("https://aiplatform.googleapis.com/v1/projects/p/locations/europe-west4/endpoints/openapi")).toBe("unknown");
  });

  it("reads Azure addresses that name their region; a resource address does not say where it processes", () => {
    expect(at("https://mistral-large-ab12.swedencentral.models.ai.azure.com/v1")).toBe("eu");
    expect(at("https://phi-4-xyz.italynorth.models.ai.azure.com/v1")).toBe("eu");
    expect(at("https://mistral-large-ab12.uksouth.models.ai.azure.com/v1")).toBe("non_eu");
    expect(at("https://ep.westeurope.inference.ml.azure.com/v1")).toBe("eu");
    // The first label is the endpoint's name, chosen by its owner: the region is the label before the suffix.
    expect(at("https://westeurope.eastus.inference.ml.azure.com/v1")).toBe("non_eu");
    expect(at("https://swedencentral.eastus.models.ai.azure.com/v1")).toBe("non_eu");
    expect(at("https://eastus.westeurope.inference.ml.azure.com/v1")).toBe("eu");
    expect(at("https://my-model.models.ai.azure.com/v1")).toBe("unknown");
    expect(at("https://my-resource.openai.azure.com/openai/v1")).toBe("unknown");
    expect(at("https://my-resource.services.ai.azure.com/openai/v1")).toBe("unknown");
  });

  it("puts a server on this network, and the quotes-only mode, where the installation runs", () => {
    expect(at("http://localhost:11434/v1", "openai-compatible", undefined, "IT")).toBe("eu");
    expect(at("http://ollama:11434/v1", "openai-compatible", undefined, "de")).toBe("eu");
    expect(at("http://10.0.0.5:8000/v1", "openai-compatible", undefined, "CH")).toBe("non_eu");
    expect(at("http://10.0.0.5:8000/v1", "openai-compatible", undefined, null)).toBe("unknown");
    expect(defaultRegion({ provider: "builtin" }, "IT")).toBe("eu");
    expect(defaultRegion({ provider: "builtin" }, null)).toBe("unknown");
    // A local address in front of Claude relays to somewhere else.
    expect(at("http://localhost:8080", "anthropic", undefined, "IT")).toBe("unknown");
  });

  it("does not guess for other addresses", () => {
    expect(at("https://llm.example.com/v1", "openai-compatible", undefined, "IT")).toBe("unknown");
    expect(at("https://api.mistral.ai/v1")).toBe("unknown");
    expect(at("not a url")).toBe("unknown");
    expect(at(null)).toBe("unknown");
  });

  it("reads the endpoint families as data: a new one is an entry, not code", () => {
    const families = [...ENDPOINT_FAMILIES, { family: "Example", suffixes: [".llm.example.net"], name: { labelBeforeSuffix: true as const }, eu: ["fra-1"], nonEu: ["nyc-1"] }];
    expect(defaultRegion({ baseUrl: "https://fra-1.llm.example.net/v1" }, null)).toBe("unknown");
    expect(defaultRegion({ baseUrl: "https://fra-1.llm.example.net/v1" }, null, families)).toBe("eu");
    expect(defaultRegion({ baseUrl: "https://nyc-1.llm.example.net/v1" }, null, families)).toBe("non_eu");
    expect(defaultRegion({ baseUrl: "https://sfo-1.llm.example.net/v1" }, null, families)).toBe("unknown");
    // Every family answers somehow: a fixed region, or where to read the region's name.
    for (const f of ENDPOINT_FAMILIES) expect(!!f.region !== !!(f.name || f.hostPattern), f.family).toBe(true);
  });

  it("lets the operator's setting win over the default", () => {
    expect(regionOf({ provider: "openai-compatible", baseUrl: "https://api.openai.com/v1", region: "eu" }, null)).toEqual({ region: "eu", regionAuto: false });
    expect(regionOf({ provider: "openai-compatible", baseUrl: "https://api.openai.com/v1", region: null }, null)).toEqual({ region: "non_eu", regionAuto: true });
  });

  it("takes the server's own models' regions from models.json and *_REGION", () => {
    const cfg = loadConfig({
      SECRET_KEY: SECRET,
      OPENAI_API_KEY: "sk-test-0000000000",
      OPENAI_BASE_URL: "https://gateway.example.com/v1",
      OPENAI_REGION: "eu",
      EMBEDDINGS_BASE_URL: "https://api.openai.com/v1",
      EMBEDDINGS_MODEL: "text-embedding-3-small",
      RERANK_BASE_URL: "http://rerank:8000/v1",
      RERANK_MODEL: "bge",
      RERANK_REGION: "non_eu",
    });
    const info = new ModelRegistry(defaultModelsFile(cfg)).describe("IT").find((a) => a.alias === "standard")!;
    expect(info.deployments.find((d) => d.id === "openai")!.region).toBe("eu");
    expect(info.deployments.find((d) => d.id === "extractive")!.region).toBe("eu");
    expect(info.search!.embeddings!.region).toBe("non_eu");
    // Set by the operator although the address is on this network.
    expect(info.search!.reranker!.region).toBe("non_eu");
    const plain = new ModelRegistry(defaultModelsFile(loadConfig({ SECRET_KEY: SECRET, OPENAI_API_KEY: "sk-test-0000000000" }))).describe(null).find((a) => a.alias === "standard")!;
    expect(plain.deployments.find((d) => d.id === "openai")!.region).toBe("non_eu");
    expect(plain.deployments.find((d) => d.id === "extractive")!.region).toBe("unknown");
  });
});

describe.skipIf(!DB)("vendor settings and regions (postgres)", () => {
  let sql: Sql;
  const PLATFORM = "platform-token-0123456789-abcdefghijklmnop";
  const built: Services[] = [];
  let app: ReturnType<typeof createApp>;
  let platformApp: ReturnType<typeof createApp>;
  let tenantId: string;
  let adminKey: string;
  const tokens: Record<string, string> = {};

  const call = async (a: ReturnType<typeof createApp>, token: string, method: string, path: string, body?: unknown) => {
    const r = await a.request(path, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    return { status: r.status, body: text ? JSON.parse(text) : null };
  };
  const admin = async (method: string, path: string, body?: unknown, status = 200) => {
    const r = await call(app, adminKey, method, `/v1/admin${path}`, body);
    expect(r.status, JSON.stringify(r.body)).toBe(status);
    return r.body;
  };
  const services = (extra: Record<string, string> = {}) => {
    const cfg = loadConfig({ SECRET_KEY: SECRET, DATABASE_URL: DB, LOG_LEVEL: "silent", SERVE_WIDGET: "false", SERVE_CONSOLE: "false", ...extra });
    const models = new ModelRegistry({ deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"] } });
    models.register(new OpenAICompatibleChat({ id: "cloud", model: "m", baseUrl: "https://api.openai.com/v1", requiresKey: false }), ["standard"]);
    const s = createServices(cfg, { sql, log: createLogger("silent"), models });
    built.push(s);
    return createApp(s);
  };

  beforeAll(async () => {
    sql = createSql(DB!, 5);
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
    app = services();
    platformApp = services({ PLATFORM_ADMIN_TOKEN: PLATFORM });
    tenantId = await createTenant(sql, "Comune");
    const k = generateAdminKey();
    await insertAdminKey(sql, tenantId, "test", k.hash, k.prefix);
    adminKey = k.key;
    for (const role of ["owner", "admin", "editor", "analyst", "agent", "viewer"] as Role[]) {
      const user = await createUser(sql, tenantId, { email: `${role}@comune.example`, name: `${role} user`, role });
      tokens[role] = (await redeemLoginCode(sql, await createLoginCode(sql, user!.id), 1, { ip: null, userAgent: null }))!.token;
    }
  });

  afterAll(async () => {
    if (!sql) return;
    for (const s of built) await s.executor.shutdown(1000);
    await sql.end({ timeout: 5 });
  });

  it("starts empty and keeps each field until it is changed or cleared", async () => {
    const empty = await admin("GET", "/settings/vendor");
    expect(empty.vendor).toEqual({ legalName: null, address: null, privacyContact: null, securityContact: null, supportPeriodMonths: null, hostingProvider: null, hostingCountry: null });
    expect(empty).toMatchObject({ editable: true, hostingInEu: null, updatedAt: null, updatedBy: null });
    expect(empty.countries).toContainEqual({ code: "IT", eu: true });
    expect(empty.countries).toContainEqual({ code: "CH", eu: false });
    // Clearing what was never set saves nothing: still no one saved them, and no stored row.
    expect(await admin("PATCH", "/settings/vendor", { legalName: null, hostingCountry: null })).toMatchObject({ updatedAt: null, updatedBy: null });
    expect(await sql`SELECT 1 FROM instance_settings WHERE key = 'vendor'`).toHaveLength(0);

    const saved = await admin("PATCH", "/settings/vendor", { legalName: "Esempio S.r.l.", address: "Via Roma 1, 00100 Roma", securityContact: "security@example.com", hostingCountry: "it" });
    expect(saved.vendor).toMatchObject({ legalName: "Esempio S.r.l.", address: "Via Roma 1, 00100 Roma", securityContact: "security@example.com", hostingCountry: "IT" });
    expect(saved).toMatchObject({ hostingInEu: true, updatedBy: "test" });
    // Another field alone: the others stay.
    const more = await admin("PATCH", "/settings/vendor", { supportPeriodMonths: 60, privacyContact: "dpo@example.com", hostingProvider: "Example Cloud" });
    expect(more.vendor).toMatchObject({ legalName: "Esempio S.r.l.", supportPeriodMonths: 60, privacyContact: "dpo@example.com", hostingProvider: "Example Cloud", hostingCountry: "IT" });
    // null clears one.
    expect((await admin("PATCH", "/settings/vendor", { address: null })).vendor).toMatchObject({ address: null, legalName: "Esempio S.r.l." });
    expect((await admin("GET", "/settings/vendor")).vendor.address).toBeNull();
  });

  it("refuses values documents could not use", async () => {
    for (const body of [{ hostingCountry: "XX" }, { hostingCountry: "Italy" }, { securityContact: "call us" }, { securityContact: "http://example.com/security" }, { supportPeriodMonths: 0 }, { legalName: "" }, { privacyContact: "javascript:alert(1)" }]) {
      const r = await call(app, adminKey, "PATCH", "/v1/admin/settings/vendor", body);
      expect(r.status, JSON.stringify(body)).toBe(400);
    }
    expect((await admin("PATCH", "/settings/vendor", { securityContact: "https://example.com/security" })).vendor.securityContact).toBe("https://example.com/security");
  });

  it("lets owners and admins read and change them, no other role", async () => {
    for (const role of ["owner", "admin"]) {
      expect((await call(app, tokens[role]!, "GET", "/v1/admin/settings/vendor")).status).toBe(200);
      expect((await call(app, tokens[role]!, "PATCH", "/v1/admin/settings/vendor", { hostingProvider: `By ${role}` })).status).toBe(200);
    }
    for (const role of ["editor", "analyst", "agent", "viewer"]) {
      const read = await call(app, tokens[role]!, "GET", "/v1/admin/settings/vendor");
      expect(read.status, role).toBe(403);
      expect(read.body.error.details).toMatchObject({ permission: "security:manage" });
      expect((await call(app, tokens[role]!, "PATCH", "/v1/admin/settings/vendor", { hostingProvider: "x" })).status, role).toBe(403);
    }
    expect((await admin("GET", "/settings/vendor")).vendor.hostingProvider).toBe("By admin");
  });

  it("leaves them to the platform operator when the platform API is on", async () => {
    const tenantSide = await call(platformApp, adminKey, "PATCH", "/v1/admin/settings/vendor", { legalName: "Tenant Ltd" });
    expect(tenantSide.status).toBe(403);
    expect(tenantSide.body.error.details).toMatchObject({ reason: "platform_operator" });
    expect((await call(platformApp, adminKey, "GET", "/v1/admin/settings/vendor")).body).toMatchObject({ editable: false, vendor: { legalName: "Esempio S.r.l." } });
    const op = await call(platformApp, PLATFORM, "PATCH", "/v1/platform/vendor", { legalName: "Operator S.p.A." });
    expect(op.status).toBe(200);
    expect(op.body).toMatchObject({ vendor: { legalName: "Operator S.p.A." }, updatedBy: "platform operator" });
    // In the tenant's audit log, as a tenant's own change is.
    const [entry] = (await call(platformApp, adminKey, "GET", "/v1/admin/audit-log?action=vendor.update&limit=1")).body.items;
    expect(entry).toMatchObject({ action: "vendor.update", actor: { type: "system", name: "platform operator" }, route: "/v1/platform/vendor", changes: { legalName: "Operator S.p.A." } });
    // A change of nothing keeps who saved them and when, and records nothing.
    const audited = async () => (await call(platformApp, adminKey, "GET", "/v1/admin/audit-log?action=vendor.update")).body.items.length;
    const entries = await audited();
    const same = await call(platformApp, PLATFORM, "PATCH", "/v1/platform/vendor", {});
    expect(same.body).toMatchObject({ updatedAt: op.body.updatedAt, updatedBy: "platform operator" });
    expect((await call(platformApp, PLATFORM, "PATCH", "/v1/platform/vendor", { legalName: "Operator S.p.A." })).body.updatedAt).toBe(op.body.updatedAt);
    expect(await audited()).toBe(entries);
    expect((await call(platformApp, "wrong-token", "PATCH", "/v1/platform/vendor", { legalName: "x" })).status).toBe(401);
    // Without the platform API the route does not exist.
    expect((await call(app, PLATFORM, "GET", "/v1/platform/vendor")).status).toBe(404);
  });

  it("gives each connection the default region of its address, and keeps the admin's correction while the address and model stay", async () => {
    await admin("PATCH", "/settings/vendor", { hostingCountry: "IT" });
    const bedrock = { name: "Bedrock EU", provider: "openai-compatible", baseUrl: "https://bedrock-runtime.eu-central-1.amazonaws.com/openai/v1", model: "openai.gpt-oss-120b-1:0" };
    const eu = await admin("POST", "/model-connections", bedrock, 201);
    expect(eu).toMatchObject({ region: "eu", regionAuto: true });
    const oai = await admin("POST", "/model-connections", { name: "OpenAI Europe", provider: "openai-compatible", baseUrl: "https://eu.api.openai.com/v1", model: "gpt-x" }, 201);
    expect(oai).toMatchObject({ region: "unknown", regionAuto: true });
    const claude = await admin("POST", "/model-connections", { name: "Claude", provider: "anthropic", model: "claude-x", apiKey: "sk-ant-test-000000000000" }, 201);
    expect(claude).toMatchObject({ region: "non_eu", regionAuto: true });
    const gw = await admin("POST", "/model-connections", { name: "Gateway", provider: "openai-compatible", baseUrl: "https://llm.example.com/v1", model: "m", region: "eu" }, 201);
    expect(gw).toMatchObject({ region: "eu", regionAuto: false });

    // The admin's correction stays when other fields change, also when the request repeats the address and model (the console sends every field).
    const at = `/model-connections/${eu.id}`;
    expect(await admin("PATCH", at, { region: "non_eu" })).toMatchObject({ region: "non_eu", regionAuto: false });
    expect(await admin("PATCH", at, { ...bedrock, name: "Bedrock EU 2", region: "non_eu" })).toMatchObject({ region: "non_eu", regionAuto: false });
    expect((await admin("GET", "/model-connections")).find((x: { id: string }) => x.id === eu.id)).toMatchObject({ region: "non_eu", regionAuto: false });
    // Another address or model is another place: back to its default, even when the request repeats the old setting.
    expect(await admin("PATCH", at, { baseUrl: "https://bedrock-runtime.eu-west-1.amazonaws.com/openai/v1" })).toMatchObject({ region: "eu", regionAuto: true });
    await admin("PATCH", at, { region: "non_eu" });
    expect(await admin("PATCH", at, { ...bedrock, model: "openai.gpt-oss-20b-1:0", region: "non_eu" })).toMatchObject({ region: "eu", regionAuto: true });
    await admin("PATCH", at, { region: "non_eu" });
    expect(await admin("PATCH", at, { ...bedrock, model: "global.anthropic.claude-x", region: "non_eu" })).toMatchObject({ region: "non_eu", regionAuto: true });
    // A new setting in the same request as the new address is the admin's choice for it.
    expect(await admin("PATCH", at, { ...bedrock, region: "unknown" })).toMatchObject({ region: "unknown", regionAuto: false });
    // null goes back to the default.
    expect(await admin("PATCH", at, { region: null })).toMatchObject({ region: "eu", regionAuto: true });
    await admin("PATCH", at, { region: "somewhere" }, 400);

    // The aliases list shows them too, the server's own models by their address.
    const standard = (await admin("GET", "/models")).find((a: { alias: string }) => a.alias === "standard");
    const regions = Object.fromEntries(standard.deployments.map((d: { id: string; region: string }) => [d.id, d.region]));
    expect(regions).toMatchObject({ [eu.id]: "eu", [oai.id]: "unknown", [claude.id]: "non_eu", [gw.id]: "eu", cloud: "non_eu", extractive: "eu" });
  });

  it("follows the hosting country for models on this network", async () => {
    const q = "/model-connections/location?provider=openai-compatible&baseUrl=" + encodeURIComponent("http://ollama:11434/v1");
    await admin("PATCH", "/settings/vendor", { hostingCountry: "IT" });
    expect(await admin("GET", q)).toMatchObject({ region: "eu" });
    await admin("PATCH", "/settings/vendor", { hostingCountry: "NO" });
    expect(await admin("GET", q)).toMatchObject({ region: "non_eu" });
    await admin("PATCH", "/settings/vendor", { hostingCountry: null });
    expect(await admin("GET", q)).toMatchObject({ region: "unknown" });
    // The model decides for a Bedrock inference profile.
    const bedrock = `/model-connections/location?provider=openai-compatible&baseUrl=${encodeURIComponent("https://bedrock-runtime.eu-central-1.amazonaws.com/openai/v1")}`;
    expect(await admin("GET", bedrock)).toMatchObject({ location: "external", region: "eu" });
    expect(await admin("GET", `${bedrock}&model=global.anthropic.claude-x`)).toMatchObject({ region: "non_eu" });
  });

  it("is read-only for tenants once the installation has several, and never names another tenant's people", async () => {
    const owner = await call(app, tokens.owner!, "PATCH", "/v1/admin/settings/vendor", { hostingProvider: "Comune's cloud" });
    expect(owner.body).toMatchObject({ editable: true, updatedBy: "owner user" });
    // A second organisation on the same server, without the platform API.
    const other = await createTenant(sql, "Altro Ente");
    const k = generateAdminKey();
    await insertAdminKey(sql, other, "other", k.hash, k.prefix);
    const user = await createUser(sql, other, { email: "owner@altro.example", name: "Altro owner", role: "owner" });
    const otherOwner = (await redeemLoginCode(sql, await createLoginCode(sql, user!.id), 1, { ip: null, userAgent: null }))!.token;
    try {
      const seen = await call(app, otherOwner, "GET", "/v1/admin/settings/vendor");
      expect(seen.status).toBe(200);
      expect(seen.body).toMatchObject({ editable: false, vendor: { hostingProvider: "Comune's cloud" }, updatedBy: null, updatedAt: owner.body.updatedAt });
      for (const token of [otherOwner, k.key, tokens.owner!]) {
        const refused = await call(app, token, "PATCH", "/v1/admin/settings/vendor", { hostingCountry: "US" });
        expect(refused.status).toBe(403);
        expect(refused.body.error.details).toMatchObject({ reason: "shared_installation" });
      }
      // The organisation that saved them still sees who did; nothing changed.
      expect((await call(app, tokens.owner!, "GET", "/v1/admin/settings/vendor")).body).toMatchObject({ editable: false, updatedBy: "owner user", vendor: { hostingProvider: "Comune's cloud" } });
      // The operator's change names the operator to every tenant.
      await call(platformApp, PLATFORM, "PATCH", "/v1/platform/vendor", { hostingProvider: "Operator cloud" });
      expect((await call(app, otherOwner, "GET", "/v1/admin/settings/vendor")).body).toMatchObject({ updatedBy: "platform operator", vendor: { hostingProvider: "Operator cloud" } });
      const logs = await sql`SELECT tenant_id FROM audit_log WHERE action = 'vendor.update' AND actor_type = 'system' AND changes->>'hostingProvider' = 'Operator cloud'`;
      expect(logs.map((r) => r.tenant_id).sort()).toEqual([tenantId, other].sort());
      // A deleted organisation takes the name of its person who saved them last with it.
      await sql`UPDATE instance_settings SET updated_by = 'Altro owner', updated_by_tenant = ${other} WHERE key = 'vendor'`;
      await call(platformApp, PLATFORM, "PATCH", `/v1/platform/tenants/${other}`, { status: "suspended" });
      expect((await call(platformApp, PLATFORM, "DELETE", `/v1/platform/tenants/${other}`)).status).toBe(204);
      expect((await call(platformApp, PLATFORM, "GET", "/v1/platform/vendor")).body).toMatchObject({ updatedBy: null, vendor: { hostingProvider: "Operator cloud" } });
      // A person's name left without their organisation is not shown to a tenant; only the operator's is.
      await sql`UPDATE instance_settings SET updated_by = 'Altro owner', updated_by_tenant = NULL WHERE key = 'vendor'`;
      expect((await call(app, tokens.owner!, "GET", "/v1/admin/settings/vendor")).body).toMatchObject({ updatedBy: null });
    } finally {
      await sql`DELETE FROM tenants WHERE id = ${other}`;
    }
    expect((await call(app, tokens.owner!, "PATCH", "/v1/admin/settings/vendor", { hostingProvider: null })).status).toBe(200);
  });

  it("checks for another tenant in the write itself, so a change sent as one is created changes nothing", async () => {
    const before = await readVendor(sql);
    const other = await createTenant(sql, "Nuovo Ente");
    try {
      // The request passed its checks while this was the only tenant; by the time it writes, it is not.
      expect(await writeVendor(sql, { hostingCountry: "US" }, { name: "owner user", tenantId })).toBeNull();
      expect(await readVendor(sql)).toEqual(before);
      // The operator's change still holds.
      expect(await writeVendor(sql, { hostingProvider: "Operator cloud" }, { name: PLATFORM_OPERATOR, tenantId: null })).toMatchObject({ changed: true });
    } finally {
      await sql`DELETE FROM tenants WHERE id = ${other}`;
    }
    expect(await writeVendor(sql, { hostingProvider: null }, { name: "owner user", tenantId })).toMatchObject({ changed: true, vendor: { hostingProvider: null } });
  });
});
