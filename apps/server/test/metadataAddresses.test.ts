/**
 * Addresses refused whatever OUTBOUND_ALLOW_PRIVATE_NETWORKS and INGEST_ALLOW_PRIVATE_NETWORKS say: all of
 * 169.254.0.0/16 and fe80::/10, the metadata services of Azure, Oracle Cloud, Alibaba Cloud and AWS (IPv6), and IPv4
 * addresses carried inside IPv6 (mapped, translated, compatible, NAT64, 6to4), also behind a name that resolves to one.
 */
import { describe, expect, it, vi } from "vitest";

/** Test names and what they resolve to (the rest goes to the real resolver). */
const NAMES: Record<string, { address: string; family: 4 | 6 }> = {
  "tencent-metadata.test": { address: "169.254.0.23", family: 4 },
  "eks-metadata.test": { address: "169.254.170.23", family: 4 },
  "azure-wire.test": { address: "168.63.129.16", family: 4 },
  "oracle-metadata.test": { address: "192.0.0.192", family: 4 },
  "link-local6.test": { address: "fe80::1", family: 6 },
  "nat64-metadata.test": { address: "64:ff9b::a9fe:a9fe", family: 6 },
  "sixtofour-metadata.test": { address: "2002:a9fe:a9fe::1", family: 6 },
};

vi.mock("node:dns", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:dns")>();
  const lookup = ((host: string, options: { all?: boolean }, callback: (...a: unknown[]) => void) => {
    const fake = NAMES[host];
    if (!fake) return (real.lookup as (...a: unknown[]) => void)(host, options, callback);
    if (options?.all) return callback(null, [fake]);
    return callback(null, fake.address, fake.family);
  }) as typeof real.lookup;
  return { ...real, lookup, default: { ...real, lookup } };
});

const { embeddedIpv4, guardedFetch, isMetadataAddress, isPrivateAddress, refusedBeforeLookup, safeFetch } = await import("../src/knowledge/safeFetch.js");

/** Every form of 169.254.169.254 (a9fe:a9fe) inside IPv6. */
const IN_IPV6 = [
  "::ffff:169.254.169.254", // IPv4-mapped, dotted
  "::ffff:a9fe:a9fe", // IPv4-mapped, as URLs write it
  "::ffff:0:a9fe:a9fe", // IPv4-translated
  "::a9fe:a9fe", // IPv4-compatible
  "64:ff9b::a9fe:a9fe", // NAT64, well-known prefix
  "64:ff9b::169.254.169.254",
  "64:ff9b:1:a9fe:a9:fe00::", // NAT64 local use, /48 prefix
  "64:ff9b:1:a9:fe:a9fe::", // /56
  "64:ff9b:1:0:a9:fea9:fe00:0", // /64
  "64:ff9b:1::a9fe:a9fe", // /96
  "2002:a9fe:a9fe::1", // 6to4
  "2002:a83f:8110::", // 6to4 of 168.63.129.16
  "2001:0:a9fe:a9fe::1", // Teredo, as the server
  "2001:0:4136:e378:8000:63bf:5601:5601", // Teredo, as the client (inverted)
  "2a00:1450:1:2:200:5efe:a9fe:a9fe", // ISATAP
  "2a00:1450:1:2::5efe:169.254.169.254", // ISATAP, dotted
];

describe("addresses refused whatever the private-network settings say", () => {

  it("refuses all of 169.254.0.0/16, fe80::/10 and the known metadata services", () => {
    for (const a of ["169.254.169.254", "169.254.170.2", "169.254.170.23", "169.254.0.23", "169.254.0.1", "169.254.255.255", "168.63.129.16", "192.0.0.192", "100.100.100.200", "fd00:ec2::254", "fe80::1", "febf:ffff::1"]) {
      expect(isMetadataAddress(a), a).toBe(true);
    }
    for (const a of ["169.253.255.255", "169.255.0.1", "168.63.129.17", "192.0.0.191", "192.0.0.193", "fec0::1", "8.8.8.8", "127.0.0.1", "::1"]) {
      expect(isMetadataAddress(a), a).toBe(false);
    }
  });

  it("finds an IPv4 address carried in IPv6, in every form", () => {
    for (const a of IN_IPV6) expect(isMetadataAddress(a), a).toBe(true);
    expect(embeddedIpv4("64:ff9b:1:a9fe:a9:fe00::")).toContain("169.254.169.254");
    expect(embeddedIpv4("2002:a83f:8110::")).toEqual(["168.63.129.16"]);
    // The same forms of a public address are not metadata (whether they are private is the other check).
    expect(embeddedIpv4("2001:0:4136:e378:8000:63bf:5601:5601")).toEqual(["65.54.227.120", "169.254.169.254"]);
    for (const a of ["::ffff:8.8.8.8", "64:ff9b::808:808", "64:ff9b:1::808:808", "2002:808:808::", "2001:4860:4860::8888", "2001:0:808:808:8000:63bf:f7f7:f7f7", "2a00:1450:1:2:200:5efe:808:808"]) {
      expect(isMetadataAddress(a), a).toBe(false);
    }
    // Local-use NAT64 counts as a private network.
    expect(isPrivateAddress("64:ff9b:1::808:808")).toBe(true);
  });

  it("refuses those addresses typed in a URL, with private networks allowed", async () => {
    for (const a of [...IN_IPV6.map((x) => `[${x}]`), "169.254.0.23", "168.63.129.16", "192.0.0.192", "[fe80::1]"]) {
      const url = new URL(`http://${a}/latest/meta-data/`);
      expect(refusedBeforeLookup(url, true), a).toMatch(/blocked address/);
      await expect(safeFetch(url.toString(), { allowPrivate: true }), a).rejects.toThrow(/blocked address/);
      await expect(guardedFetch(true)(url.toString()), a).rejects.toThrow(/blocked address/);
    }
  });

  it("refuses a name that resolves to one, with private networks allowed", async () => {
    for (const host of Object.keys(NAMES)) {
      const err = await safeFetch(`http://${host}/`, { allowPrivate: true }).catch((e: unknown) => e as Error);
      expect(`${err.message} ${(err.cause as Error | undefined)?.message ?? ""}`, host).toMatch(/blocked address/);
      const viaModel = await guardedFetch(true)(`http://${host}/v1/models`).catch((e: unknown) => e as Error);
      expect(`${viaModel.message} ${((viaModel as Error).cause as Error | undefined)?.message ?? ""}`, host).toMatch(/blocked address/);
    }
  });
});
