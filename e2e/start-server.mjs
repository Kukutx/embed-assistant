// Starts a fresh m-ai-a for the browser tests: recreates the test database, seeds it with
// the first-run data, saves the admin key for the tests, then runs the built server in the foreground.
// Needs PostgreSQL with pgvector and `pnpm -r build`. Uses no model provider: answers come from the
// built-in extractive mode, so the tests are free and deterministic.
import { execFileSync, spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { startMailSink } from "./mail-sink.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const server = join(root, "apps", "server");
const url = new URL(process.env.E2E_DATABASE_URL ?? "postgres://postgres:postgres@localhost:5432/m_ai_a_e2e");
const database = url.pathname.slice(1);
// The database is dropped and recreated, so refuse any name that does not mark it as a test database.
if (!/^[a-z0-9_]*e2e[a-z0-9_]*$/.test(database)) throw new Error(`E2E_DATABASE_URL must name a throwaway database with "e2e" in its name, not ${database}`);

const postgres = (await import(pathToFileURL(createRequire(join(server, "package.json")).resolve("postgres")).href)).default;
const admin = postgres({ ...Object.fromEntries(["host", "port", "username", "password"].map((k) => [k, decodeURIComponent(url[k])])), database: "postgres", max: 1, onnotice: () => {} });
await admin.unsafe(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
await admin.unsafe(`CREATE DATABASE ${database}`);
await admin.end();

const port = process.env.E2E_PORT ?? "8788";
// PUBLIC_BASE_URL makes the seeded widget accept this origin, so the demo page can embed it.
// API sources read a test API that the tests start on this machine (a private address).
const env = { ...process.env, NODE_ENV: "production", DATABASE_URL: url.href, PORT: port, PUBLIC_BASE_URL: `http://localhost:${port}`, LOG_LEVEL: "warn", INGEST_ALLOW_PRIVATE_NETWORKS: "true" };
// A fixed key for a throwaway database; never used outside these tests.
env.SECRET_KEY = "e2e-only-secret-key-not-for-real-use-0123456789";
// E-mail goes to a sink on a free port; tests read e2e/.mail.jsonl (set-password links, notices).
const sink = await startMailSink(join(root, "e2e", ".mail.jsonl"));
env.SMTP_URL = `smtp://127.0.0.1:${sink.port}`;
env.MAIL_FROM = "Console <console@example.com>";
for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OPENAI_BASE_URL", "OLLAMA_BASE_URL", "EMBEDDINGS_BASE_URL", "RERANK_BASE_URL", "LOCAL_EMBEDDINGS", "MODELS_CONFIG"]) delete env[k];

const seeded = execFileSync(process.execPath, [join(server, "dist", "cli", "seed.js")], { env, encoding: "utf8" });
const adminKey = /\bga_admin_\S+/.exec(seeded)?.[0];
const widgetId = /\/demo\?widget=(wgt_\w+)/.exec(seeded)?.[1];
// The output holds the admin key and widget secrets, so it is not repeated in the error.
if (!adminKey || !widgetId) throw new Error(`the seed output has no ${adminKey ? "demo widget link" : "admin key"}; check apps/server/src/cli/seed.ts`);
writeFileSync(join(root, "e2e", ".seed.json"), JSON.stringify({ adminKey, widgetId }), { mode: 0o600 });

const child = spawn(process.execPath, [join(server, "dist", "main.js")], { env, stdio: "inherit" });
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill(signal));
child.on("exit", (code) => process.exit(code ?? 0));
