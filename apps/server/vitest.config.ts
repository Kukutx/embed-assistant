import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // API test files share one Postgres database, so they run one after another.
    fileParallelism: false,
    testTimeout: 20_000,
    // Setup hooks migrate a fresh schema, which can be slow on some machines.
    hookTimeout: 60_000,
  },
});
