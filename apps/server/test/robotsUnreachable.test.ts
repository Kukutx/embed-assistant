/**
 * A website crawl reads robots.txt first (RFC 9309): a site that does not answer is said as such, with its cause,
 * and "robots.txt answered HTTP …" is kept for a server error or 429 (1.0.46). No database: a site on this machine.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fetchRobots, RobotsUnreachable, SiteUnreachable, whyNoAnswer } from "../src/knowledge/crawl.js";

const listen = (s: Server) => new Promise<string>((ok) => s.listen(0, "127.0.0.1", () => ok(`http://127.0.0.1:${(s.address() as AddressInfo).port}`)));
const opts = { allowPrivate: true };

describe("robots.txt of a website source", () => {
  let status = 200;
  const site = createServer((_, res) => res.writeHead(status, { "content-type": "text/plain", connection: "close" }).end("User-agent: *\nDisallow: /private\n"));
  /** A site that takes the connection and never answers. */
  const silent = createServer(() => {});
  let origin = "";
  let silentOrigin = "";
  /** An address nothing listens on: a server started and closed again. */
  let closed = "";
  beforeAll(async () => {
    origin = await listen(site);
    silentOrigin = await listen(silent);
    const gone = createServer();
    closed = await listen(gone);
    await new Promise((ok) => gone.close(ok));
  });
  afterAll(() => {
    site.close();
    silent.closeAllConnections();
    silent.close();
  });

  it("says the site does not answer, with the network's cause, when nothing answers", async () => {
    const err = await fetchRobots(closed, opts).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SiteUnreachable);
    expect(err).not.toBeInstanceOf(RobotsUnreachable);
    expect((err as Error).message).toBe(`the site does not answer at ${closed} (the connection was refused), so no page was read and nothing changed`);
  });

  it("says a site that takes the connection and never answers gives no answer in time", async () => {
    const started = Date.now();
    const err = await fetchRobots(silentOrigin, { ...opts, timeoutMs: 300 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SiteUnreachable);
    expect((err as Error).message).toBe(`the site does not answer at ${silentOrigin} (no answer in time), so no page was read and nothing changed`);
    // Within the time asked for, not the fetch's default.
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("says a secure connection to a site that does not speak TLS could not be set up", async () => {
    const tls = origin.replace("http:", "https:");
    const err = await fetchRobots(tls, opts).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SiteUnreachable);
    expect((err as Error).message).toBe(`the site does not answer at ${tls} (the secure connection could not be set up), so no page was read and nothing changed`);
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

/** Errors as fetch (undici) reports them: a TypeError "fetch failed" with the network error as its cause. */
const fetchFailed = (code: string, message: string) => new TypeError("fetch failed", { cause: Object.assign(new Error(message), { code }) });

describe("the cause of a site that does not answer", () => {
  it("is read from the error codes, never from the message, where a host name may say anything", () => {
    expect(whyNoAnswer(fetchFailed("ENOTFOUND", "getaddrinfo ENOTFOUND ssl.invalid"))).toBe("the name was not found");
    expect(whyNoAnswer(fetchFailed("ENOTFOUND", "getaddrinfo ENOTFOUND timeout.invalid"))).toBe("the name was not found");
    expect(whyNoAnswer(fetchFailed("ECONNREFUSED", "connect ECONNREFUSED tls-timeout.example:443"))).toBe("the connection was refused");
    expect(whyNoAnswer(fetchFailed("EAI_AGAIN", "getaddrinfo EAI_AGAIN certificate.example"))).toBe("the name could not be looked up for now");
    expect(whyNoAnswer(fetchFailed("ECONNRESET", "read ECONNRESET"))).toBe("the connection was closed");
    // A message alone says nothing.
    expect(whyNoAnswer(new Error("self-signed certificate timed out over ssl"))).toBe("no connection");
  });

  it("names a timeout, by its code or by the abort that ends the wait", () => {
    expect(whyNoAnswer(fetchFailed("ETIMEDOUT", "connect ETIMEDOUT 192.0.2.1:443"))).toBe("no answer in time");
    expect(whyNoAnswer(fetchFailed("UND_ERR_HEADERS_TIMEOUT", "Headers Timeout Error"))).toBe("no answer in time");
    expect(whyNoAnswer(new DOMException("The operation was aborted due to timeout", "TimeoutError"))).toBe("no answer in time");
    expect(whyNoAnswer(new DOMException("This operation was aborted", "AbortError"))).toBe("no answer in time");
  });

  it("names a certificate that could not be verified, and gives a code it has no words for", () => {
    for (const code of ["DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "CERT_HAS_EXPIRED", "ERR_TLS_CERT_ALTNAME_INVALID"]) {
      expect(whyNoAnswer(fetchFailed(code, "certificate problem"))).toBe("its TLS certificate could not be verified");
    }
    expect(whyNoAnswer(fetchFailed("ERR_SSL_WRONG_VERSION_NUMBER", "wrong version number"))).toBe("the secure connection could not be set up");
    expect(whyNoAnswer(fetchFailed("EPROTO", "protocol error"))).toBe("no connection: EPROTO");
  });
});
