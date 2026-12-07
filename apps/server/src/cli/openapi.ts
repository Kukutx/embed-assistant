/** Print the OpenAPI document without a database: `pnpm --filter @embed-assistant/server openapi > openapi.json` */
import { Hono } from "hono";
import { loadConfigOrExit } from "../config.js";
import { registerRoutes } from "../http/app.js";
import { openApiDocument } from "../http/define.js";
import type { AppEnv, Services } from "../http/env.js";
import { serverVersion } from "../services.js";

const cfg = loadConfigOrExit({ SECRET_KEY: "x".repeat(32), ...process.env });
const app = new Hono<AppEnv>();
// Route registration only records specs; handlers never run here.
registerRoutes(app, { cfg } as unknown as Services, null as never);
process.stdout.write(JSON.stringify(openApiDocument(cfg.PUBLIC_BASE_URL, serverVersion()), null, 2) + "\n");
