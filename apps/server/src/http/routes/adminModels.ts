import type { Context, Hono } from "hono";
import { z } from "zod";
import { ErrorCode, ModelConnection, ModelConnectionInput, ModelConnectionPatch, ModelConnectionProbe, ModelConnectionTestResult, ModelList } from "@embed-assistant/protocol";
import { ApiError, badRequest, notFound } from "../../lib/errors.js";
import {
  createConnection,
  deleteConnection,
  describeConnectionError,
  getConnection,
  listConnections,
  listProviderModels,
  probeTarget,
  targetProblem,
  testConnection,
  toModelConnection,
  updateConnection,
  type ConnectionDeps,
} from "../../models/connections.js";
import { param, route } from "../define.js";
import type { AppEnv, Services } from "../env.js";

const tid = (c: Context<AppEnv>) => c.get("tenantId");
const isUniqueViolation = (err: unknown) => (err as { code?: string })?.code === "23505";

/** AI models a tenant's admins connect in the console (cloud API keys or their own model servers). */
export function adminModelRoutes(app: Hono<AppEnv>, s: Services): void {
  const { sql } = s;
  const A = "Admin";
  const deps: ConnectionDeps = { sql, key: s.secretsKey, allowPrivate: s.cfg.OUTBOUND_ALLOW_PRIVATE_NETWORKS };
  const conflict = (name: string) => new ApiError(ErrorCode.Conflict, `a model named "${name}" already exists`);

  route(app, { method: "get", path: "/v1/admin/model-connections", tag: A, summary: "List the AI models connected in the console", auth: "admin", response: { status: 200, schema: z.array(ModelConnection) } },
    async (c) => c.json((await listConnections(sql, tid(c))).map(toModelConnection)));

  route(app, {
      method: "post", path: "/v1/admin/model-connections", tag: A, summary: "Connect an AI model",
      description:
        "A Claude model (`anthropic`, with an API key) or any server that speaks the OpenAI Chat Completions protocol " +
        "(`openai-compatible`: OpenAI, Ollama, vLLM, LM Studio, gateways). It serves the listed model aliases for this tenant " +
        "before the server's own models, which stay as failover. The key is stored encrypted and never returned. " +
        "Addresses on a private network need OUTBOUND_ALLOW_PRIVATE_NETWORKS=true on the server. Other replicas load the change within 15 seconds.",
      auth: "admin", body: ModelConnectionInput, response: { status: 201, schema: ModelConnection },
    },
    async (c, { body }) => {
      const problem = targetProblem(body);
      if (problem) throw badRequest(problem);
      try {
        const row = await createConnection(deps, tid(c), body);
        await s.connections.refresh();
        return c.json(toModelConnection(row), 201);
      } catch (err) {
        if (isUniqueViolation(err)) throw conflict(body.name);
        throw err;
      }
    });

  route(app, { method: "patch", path: "/v1/admin/model-connections/{id}", tag: A, summary: "Update a connected AI model", description: "Leave out `apiKey` to keep the stored key; `null` removes it.", auth: "admin", body: ModelConnectionPatch, response: { status: 200, schema: ModelConnection } },
    async (c, { body }) => {
      const current = await getConnection(sql, tid(c), param(c, "id"));
      if (!current) throw notFound("model connection");
      const problem = targetProblem({
        provider: body.provider ?? current.provider,
        baseUrl: body.baseUrl !== undefined ? body.baseUrl : current.base_url,
        apiKey: body.apiKey !== undefined ? body.apiKey : current.api_key_enc ? "stored" : null,
      });
      if (problem) throw badRequest(problem);
      try {
        const row = await updateConnection(deps, tid(c), current.id, body);
        if (!row) throw notFound("model connection");
        await s.connections.refresh();
        return c.json(toModelConnection(row));
      } catch (err) {
        if (isUniqueViolation(err)) throw conflict(body.name ?? current.name);
        throw err;
      }
    });

  route(app, { method: "delete", path: "/v1/admin/model-connections/{id}", tag: A, summary: "Disconnect an AI model", description: "Assistants keep their alias; the server's own models (or another connection) serve it from now on.", auth: "admin", response: { status: 204 } },
    async (c) => {
      if (!(await deleteConnection(sql, tid(c), param(c, "id")))) throw notFound("model connection");
      await s.connections.refresh();
      return c.body(null, 204);
    });

  route(app, {
      method: "post", path: "/v1/admin/model-connections/test", tag: A, summary: "Try connection details",
      description: "Sends a one-line prompt with the given details (saved or not) and reports the reply or the error. Leave out `apiKey` and pass `connectionId` to use a saved connection's key.",
      auth: "admin", body: ModelConnectionProbe, response: { status: 200, schema: ModelConnectionTestResult },
    },
    async (c, { body }) => {
      if (!body.model) throw badRequest("model is required");
      const target = await probeTarget(deps, tid(c), body);
      return c.json(await testConnection(target, deps.allowPrivate));
    });

  route(app, {
      method: "post", path: "/v1/admin/model-connections/models", tag: A, summary: "List the models a server offers",
      description: "Calls the server's model list (`GET {baseUrl}/models`; for Anthropic `GET /v1/models`) so the console can offer the names to pick from.",
      auth: "admin", body: ModelConnectionProbe, response: { status: 200, schema: ModelList },
    },
    async (c, { body }) => {
      const target = await probeTarget(deps, tid(c), body);
      try {
        return c.json({ models: await listProviderModels(target, deps.allowPrivate) });
      } catch (err) {
        throw badRequest(describeConnectionError(err, deps.allowPrivate));
      }
    });
}
