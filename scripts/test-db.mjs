#!/usr/bin/env node
// Runs the server tests against a Postgres test database on any OS (the API tests drop and recreate its schema).
import { spawnSync } from "node:child_process";

const url = process.env.TEST_DATABASE_URL || "postgres://postgres:postgres@localhost:5432/embed_assistant_test";
const result = spawnSync("pnpm", ["--filter", "@embed-assistant/server", "test", ...process.argv.slice(2)], {
  stdio: "inherit",
  shell: process.platform === "win32",
  env: { ...process.env, TEST_DATABASE_URL: url },
});
process.exit(result.status ?? 1);
