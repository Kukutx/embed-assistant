/**
 * Redirects in safeFetch: GET and HEAD follow up to five, checked at each hop; one more (a loop, most often) fails with
 * "too many redirects" instead of handing the last redirect on as if it were the page. Other methods follow none.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FetchBlockedError, safeFetch } from "../src/knowledge/safeFetch.js";
import { outboundProblem } from "../src/lib/outbound.js";

let server: Server;
let base: string;
const seen: string[] = [];

beforeAll(async () => {
  server = createServer((rq, rs) => {
    seen.push(`${rq.method} ${rq.url}`);
    const hop = /^\/hop\/(\d+)$/.exec(rq.url ?? "");
    if (rq.url === "/loop") return void rs.writeHead(302, { location: "/loop" }).end();
    if (hop && Number(hop[1]) > 0) return void rs.writeHead(301, { location: `/hop/${Number(hop[1]) - 1}` }).end();
    rs.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server?.close();
});

beforeEach(() => {
  seen.length = 0;
});

describe("safeFetch redirects", () => {
  it("follows five redirects to the page", async () => {
    const doc = await safeFetch(`${base}/hop/5`, { allowPrivate: true });
    expect(doc).toMatchObject({ status: 200, body: '{"ok":true}', url: `${base}/hop/0` });
    expect(seen).toHaveLength(6);
  });

  it("fails with too many redirects on the sixth, and on a loop, without a further request", async () => {
    for (const path of ["/hop/6", "/loop"]) {
      seen.length = 0;
      const err = await safeFetch(`${base}${path}`, { allowPrivate: true }).catch((e: unknown) => e);
      expect(err, path).toBeInstanceOf(FetchBlockedError);
      expect((err as Error).message, path).toBe("too many redirects");
      expect(outboundProblem(err, true).code, path).toBe("bad_response");
      expect(seen, path).toHaveLength(6);
    }
    await expect(safeFetch(`${base}/hop/3`, { allowPrivate: true, maxRedirects: 2 })).rejects.toThrow("too many redirects");
  });

  it("hands a redirect on as it is where it follows none: other methods, or no redirects asked for", async () => {
    expect(await safeFetch(`${base}/loop`, { allowPrivate: true, method: "POST", body: "{}" })).toMatchObject({ status: 302, headers: { location: "/loop" } });
    expect(await safeFetch(`${base}/loop`, { allowPrivate: true, maxRedirects: 0 })).toMatchObject({ status: 302 });
    expect(seen).toEqual(["POST /loop", "GET /loop"]);
  });
});
