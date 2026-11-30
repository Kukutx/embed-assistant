/** Tracing end to end: with an OTLP endpoint set, spans reach the collector over HTTP with the service's name. */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, it, vi } from "vitest";
import { initTelemetry, withSpan } from "../src/lib/telemetry.js";

it("exports spans to the configured OTLP endpoint", async () => {
  const posts: { path: string; body: Buffer }[] = [];
  const collector = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      posts.push({ path: req.url ?? "", body: Buffer.concat(chunks) });
      res.writeHead(200, { "content-type": "application/x-protobuf" }).end();
    });
  });
  await new Promise<void>((r) => collector.listen(0, "127.0.0.1", r));
  const port = (collector.address() as AddressInfo).port;
  try {
    // The exporter reads its settings from the process environment, as in production; nothing inherited may redirect or disable it.
    for (const name of Object.keys(process.env).filter((n) => n.startsWith("OTEL_"))) vi.stubEnv(name, undefined);
    vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", `http://127.0.0.1:${port}`);
    vi.stubEnv("OTEL_SERVICE_NAME", "otlp-check");
    vi.stubEnv("OTEL_BSP_SCHEDULE_DELAY", "0");
    const handle = await initTelemetry("9.9.9");
    expect(handle).not.toBeNull();
    try {
      await withSpan("otlp.check", {}, async () => "ok");
    } finally {
      await handle?.shutdown();
    }
    expect(posts.map((p) => p.path)).toContain("/v1/traces");
    const body = Buffer.concat(posts.map((p) => p.body)).toString("latin1");
    expect(body).toContain("otlp.check");
    expect(body).toContain("otlp-check");
  } finally {
    vi.unstubAllEnvs();
    await new Promise((r) => collector.close(r));
  }
});
