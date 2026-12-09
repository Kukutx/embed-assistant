/**
 * Console passwords: argon2id in the PHC string format from Node's crypto.argon2 and from the WebAssembly
 * fallback (Node 22), which must give the same strings; the queue in front of them; the rules for new passwords.
 */
import * as nodeCrypto from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { approximateAddress, browserFamily } from "../src/auth/mailTexts.js";
import { ARGON2, commonPasswords, HashQueue, parsePhc, PasswordHasher, passwordRule } from "../src/auth/password.js";
import { ApiError } from "../src/lib/errors.js";

const hasNodeArgon2 = typeof (nodeCrypto as unknown as { argon2?: unknown }).argon2 === "function";

/** Made on Node 26 with crypto.argon2 (OWASP parameters); every Node must verify them. */
const FIXED = [
  ["correct horse battery staple, twice", "$argon2id$v=19$m=19456,t=2,p=1$byTblWH0Koh4hqWNLldHng$tKlTsO5zpZ/vrkXlWDY/xFC9F49dlBBfEzR+qyb71oA"],
  ["Ünïcödé pässwörd with ﬃ ligature", "$argon2id$v=19$m=19456,t=2,p=1$SW3NrlrRS9zGjQa10sOSvQ$mxu9f+SPR0JAr4NwmP9yzsyQUGuHY/nBZLNFehEBJfo"],
] as const;

describe("password hashing", () => {
  const wasm = new PasswordHasher({ prefer: "wasm" });
  const native = hasNodeArgon2 ? new PasswordHasher() : null;
  afterAll(async () => {
    await wasm.close();
    await native?.close();
  });

  it("uses Node's argon2 where it exists, else WebAssembly", () => {
    expect(wasm.kind).toBe("wasm");
    if (native) expect(native.kind).toBe("node");
  });

  for (const [name, hasher] of [["WebAssembly", () => wasm], ["Node", () => native]] as const) {
    it.skipIf(name === "Node" && !hasNodeArgon2)(`${name}: writes OWASP's argon2id parameters and checks the password`, async () => {
      const h = hasher()!;
      const phc = await h.hash("a long enough sentence to remember");
      expect(phc).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$[A-Za-z0-9+/]{22}\$[A-Za-z0-9+/]{43}$/);
      expect(parsePhc(phc)?.params).toEqual(ARGON2);
      expect(await h.verify(phc, "a long enough sentence to remember")).toBe(true);
      expect(await h.verify(phc, "a long enough sentence to remembeR")).toBe(false);
      expect(await h.verify(phc, "")).toBe(false);
      // Two hashes of one password differ (random salt).
      expect(await h.hash("a long enough sentence to remember")).not.toBe(phc);
    });
  }

  it("verifies the strings made on Node 26 with the WebAssembly implementation (Node 22)", async () => {
    for (const [password, phc] of FIXED) {
      expect(await wasm.verify(phc, password)).toBe(true);
      expect(await wasm.verify(phc, `${password}!`)).toBe(false);
    }
  });

  it.skipIf(!hasNodeArgon2)("gives the same string from both implementations for the same salt", async () => {
    const salt = Buffer.from("0123456789abcdef");
    const a = await native!.hash("same password on two servers", salt);
    const b = await wasm.hash("same password on two servers", salt);
    expect(a).toBe(b);
    expect(await wasm.verify(a, "same password on two servers")).toBe(true);
    expect(await native!.verify(b, "same password on two servers")).toBe(true);
    for (const [password, phc] of FIXED) expect(await native!.verify(phc, password)).toBe(true);
  });

  it("compares after NFKC normalization: the same password typed elsewhere matches", async () => {
    // Full-width letters and a ligature are the same text after NFKC.
    const phc = await wasm.hash("office suite password");
    expect(await wasm.verify(phc, "ｏﬃce suite password")).toBe(true);
  });

  it("refuses stored values that are not argon2id with sane parameters", async () => {
    expect(parsePhc("$argon2i$v=19$m=19456,t=2,p=1$byTblWH0Koh4hqWNLldHng$tKlTsO5zpZ/vrkXlWDY/xFC9F49dlBBfEzR+qyb71oA")).toBeNull();
    expect(parsePhc("$argon2id$v=19$m=999999,t=2,p=1$byTblWH0Koh4hqWNLldHng$tKlTsO5zpZ/vrkXlWDY/xFC9F49dlBBfEzR+qyb71oA")).toBeNull();
    expect(await wasm.verify("plain text", "plain text")).toBe(false);
    expect(wasm.needsRehash(FIXED[0][1])).toBe(false);
    expect(wasm.needsRehash("$argon2id$v=19$m=4096,t=3,p=1$byTblWH0Koh4hqWNLldHng$tKlTsO5zpZ/vrkXlWDY/xFC9F49dlBBfEzR+qyb71oA")).toBe(true);
  });

  it("runs the WebAssembly hashes off the main thread", async () => {
    let ticks = 0;
    let longest = 0;
    let last = performance.now();
    const timer = setInterval(() => {
      const now = performance.now();
      longest = Math.max(longest, now - last);
      last = now;
      ticks++;
    }, 2);
    const started = performance.now();
    await Promise.all([wasm.hash("first of three sentences"), wasm.hash("second of three sentences"), wasm.hash("third of three sentences")]);
    const took = performance.now() - started;
    clearInterval(timer);
    // On the main thread the timer could not run until all three were done.
    expect(longest).toBeLessThan(Math.max(60, took / 2));
    expect(ticks).toBeGreaterThan(3);
  });
});

describe("hash queue", () => {
  it("runs a few at a time, lets a few wait, and answers 503 busy beyond that", async () => {
    const q = new HashQueue(2, 3);
    let running = 0;
    let most = 0;
    const gates: (() => void)[] = [];
    const job = () =>
      q.run(async () => {
        running++;
        most = Math.max(most, running);
        await new Promise<void>((r) => gates.push(r));
        running--;
      });
    const jobs = Array.from({ length: 5 }, job);
    let refused: unknown;
    try {
      await job();
    } catch (err) {
      refused = err;
    }
    expect(refused).toBeInstanceOf(ApiError);
    expect((refused as ApiError).status).toBe(503);
    expect((refused as ApiError).retryAfterSeconds).toBe(1);
    expect((refused as ApiError).details).toEqual({ reason: "password_queue" });
    while (gates.length || running) {
      await new Promise((r) => setTimeout(r, 1));
      gates.shift()?.();
    }
    await Promise.all(jobs);
    expect(most).toBe(2);
    expect(q.load).toEqual({ running: 0, waiting: 0 });
  });

  it("gives the WebAssembly path one hash at a time with 10 waiting, Node's 2 with 50", () => {
    expect(new PasswordHasher({ prefer: "wasm" }).queue).toMatchObject({ concurrency: 1, maxWaiting: 10 });
    if (hasNodeArgon2) expect(new PasswordHasher().queue).toMatchObject({ concurrency: 2, maxWaiting: 50 });
  });
});

describe("password rules", () => {
  const ctx = { email: "alice.rossi@comune.example", organisation: "Comune di Esempio" };

  it("asks for 15 to 128 characters, counted after NFKC normalization", () => {
    expect(passwordRule("a".repeat(14), ctx)).toBe("too_short");
    expect(passwordRule("plain but long!", ctx)).toBeNull();
    expect(passwordRule("x".repeat(128), ctx)).toBeNull();
    expect(passwordRule("x".repeat(129), ctx)).toBe("too_long");
    // 13 characters typed, 15 after NFKC (the ligature is three letters).
    expect([..."ﬃ office desk"].length).toBe(13);
    expect(passwordRule("ﬃ office deskk", ctx)).toBeNull();
    // Characters outside the basic plane count once each.
    expect(passwordRule("😀".repeat(14), ctx)).toBe("too_short");
  });

  it("has no character-class rules", () => {
    expect(passwordRule("all lower case words here", ctx)).toBeNull();
  });

  it("refuses the e-mail, its local part and the organization's name inside a password", () => {
    expect(passwordRule("my alice.rossi@comune.example", ctx)).toBe("contains_email");
    expect(passwordRule("hello Alice-Rossi my friend", ctx)).toBe("contains_email");
    expect(passwordRule("we love comune di esempio", ctx)).toBe("contains_org");
    // Short parts are not compared.
    expect(passwordRule("a quiet bookshelf corner", { email: "al@x.example", organisation: "ACM" })).toBeNull();
  });

  it("refuses common passwords from the bundled list, in any case", () => {
    expect(passwordRule("1qaz2wsx3edc4rfv", ctx)).toBe("common");
    expect(passwordRule("1QAZ2WSX3EDC4RFV", ctx)).toBe("common");
    expect(passwordRule("123456789987654321", ctx)).toBe("common");
  });
});

describe("the server package", () => {
  it("ships the common-password list (package files) and reads it at start", () => {
    const pkg = JSON.parse(readFileSync(join(import.meta.dirname, "..", "package.json"), "utf8")) as { files: string[] };
    // `pnpm deploy` (the Docker image) copies only these folders.
    expect(pkg.files).toContain("data");
    expect(existsSync(join(import.meta.dirname, "..", "data", "common-passwords.txt"))).toBe(true);
    expect(commonPasswords().size).toBe(10_000);
  });
});

describe("notice texts", () => {
  it("names an approximate address: a /24 for IPv4, a /48 for IPv6", () => {
    expect(approximateAddress("203.0.113.57")).toBe("203.0.113.*");
    expect(approximateAddress("2001:db8::1")).toBe("2001:db8:0::/48");
    expect(approximateAddress("2001:db8:85a3:8d3:1319:8a2e:370:7348")).toBe("2001:db8:85a3::/48");
    expect(approximateAddress(null)).toBe("?");
  });

  it("names the browser from a fixed list, never with the text a client sent", () => {
    expect(browserFamily("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36")).toBe("Chrome, Windows");
    expect(browserFamily("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile Safari/604.1")).toBe("Safari, iOS");
    expect(browserFamily("Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0")).toBe("Firefox, Linux");
    expect(browserFamily("Call +39 000 000 or visit https://phish.example")).toBe("?");
  });
});
