/**
 * A website crawl reads robots.txt first (RFC 9309): a site that does not answer is said as such, with its cause,
 * and "robots.txt answered HTTP …" is kept for a server error or 429 (1.0.46). No database: a site on this machine.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fetchRobots, RobotsUnreachable, SiteUnreachable } from "../src/knowledge/crawl.js";

const listen = (s: Server) => new Promise<string>((ok) => s.listen(0, "127.0.0.1", () => ok(`http://127.0.0.1:${(s.address() as AddressInfo).port}`)));
const opts = { allowPrivate: true };

describe("robots.txt of a website source", () => {
  let status = 200;
  const site = createServer((_, res) => res.writeHead(status, { "content-type": "text/plain", connection: "close" }).end("User-agent: *\nDisallow: /private\n"));
  let origin = "";
  /** An address nothing listens on: a server started and closed again. */
  let closed = "";
  beforeAll(async () => {
    origin = await listen(site);
    const gone = createServer();
    closed = await listen(gone);
    await new Promise((ok) => gone.close(ok));
  });
  afterAll(() => site.close());

  it("says the site does not answer, with the network's cause, when nothing answers", async () => {
    const err = await fetchRobots(closed, opts).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SiteUnreachable);
    expect(err).not.toBeInstanceOf(RobotsUnreachable);
    expect((err as Error).message).toBe(`the site does not answer at ${closed} (ECONNREFUSED), so no page was read and nothing changed`);
  });

  it("keeps robots.txt as the cause for a server error or 429, and reads it otherwise", async () => {
    for (const s of [503, 500, 429]) {
      status = s;
      const err = await fetchRobots(origin, opts).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(RobotsUnreachable);
      expect((err as Error).message).toBe(`robots.txt answered HTTP ${s}`);
    }
    // A site without one (404) sets no rules; one it has is read.
    status = 404;
    expect(await fetchRobots(origin, opts)).toEqual({ allow: [], disallow: [], sitemaps: [] });
    status = 200;
    expect((await fetchRobots(origin, opts)).disallow).toEqual(["/private"]);
  });
});
