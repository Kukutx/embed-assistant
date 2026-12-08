// Where a model or search provider processes the data: in the EU, outside it, or not known from its address.
import { isEuCountry, Region } from "@embed-assistant/protocol";
import { ENDPOINT_FAMILIES, type EndpointFamily } from "./endpointRegions.js";
import { ANTHROPIC_API_URL, isLocalModelUrl } from "./location.js";

const pattern = (p: string) => new RegExp(p, "i");

/** The family of a known cloud address, or null. */
function familyOf(host: string, families: readonly EndpointFamily[]): { f: EndpointFamily; suffix?: string } | null {
  const labels = host.split(".");
  for (const f of families) {
    if (f.hosts?.includes(host)) return { f };
    const suffix = f.suffixes?.find((s) => host.endsWith(s) && host.length > s.length);
    if (suffix && (!f.labelPrefix || labels.some((l) => l.startsWith(f.labelPrefix!)))) return { f, suffix };
  }
  return null;
}

/** The region a family gives an address (and model), from its fixed answer or its lists of names. */
function familyRegion(f: EndpointFamily, suffix: string | undefined, url: URL, model: string | undefined): Region {
  if (f.region) return f.region;
  const host = url.hostname.toLowerCase();
  const labels = host.split(".");
  const listed = (n: string) => !!f.eu?.includes(n) || !!f.nonEu?.includes(n);
  const n = f.name;
  const name = !n
    ? undefined
    : "label" in n
      ? labels.find((l) => pattern(n.label).test(l))
      : "beforeSuffix" in n
        ? host.slice(0, host.length - (suffix?.length ?? 0))
        : "anyListedLabel" in n
          ? labels.find(listed)
          : pattern(n.path).exec(url.pathname)?.[1]?.toLowerCase();
  if (!name) return "unknown";
  const byAddress: Region = f.eu?.includes(name) ? "eu" : f.nonEu?.includes(name) || (f.nonEuPattern && pattern(f.nonEuPattern).test(name)) ? "non_eu" : "unknown";
  if (!f.modelProfile) return byAddress;
  const profile = pattern(f.modelProfile.pattern).exec((model ?? "").split("/").pop()!)?.[1]?.toLowerCase();
  if (!profile) return byAddress;
  // A profile that may route outside the EU wins over the address; an EU profile holds only from an EU address.
  if (!f.modelProfile.eu.includes(profile)) return "non_eu";
  return byAddress === "eu" ? "eu" : "unknown";
}

export interface RegionTarget {
  /** `anthropic`, `openai-compatible`, `builtin` (the quotes-only mode) or undefined for search providers. */
  provider?: string | undefined;
  baseUrl?: string | null | undefined;
  model?: string | undefined;
}

/**
 * The default region of a model or search provider from its address (`families`: the known cloud endpoints, data in
 * endpointRegions.ts). A server on this network, and the quotes-only mode, are where the installation runs: `eu` when
 * the vendor's hosting country is an EU member state, `non_eu` for another country, `unknown` without one. Claude with
 * no address is Anthropic's API. Any other address: `unknown`.
 */
export function defaultRegion(t: RegionTarget, hostingCountry: string | null | undefined, families: readonly EndpointFamily[] = ENDPOINT_FAMILIES): Region {
  const here = (): Region => (hostingCountry ? (isEuCountry(hostingCountry) ? "eu" : "non_eu") : "unknown");
  if (t.provider === "builtin" || t.provider === "builtin-extractive") return here();
  const address = t.baseUrl || (t.provider === "anthropic" ? ANTHROPIC_API_URL : null);
  if (!address) return "unknown";
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return "unknown";
  }
  const known = familyOf(url.hostname.toLowerCase(), families);
  if (known) return familyRegion(known.f, known.suffix, url, t.model);
  // A local address in front of Claude is a relay to somewhere else.
  if (isLocalModelUrl(address)) return t.provider === "anthropic" ? "unknown" : here();
  return "unknown";
}

/** A stored region (an admin's or the operator's setting), or null when it is none of the known values. */
export const storedRegion = (value: unknown): Region | null => {
  const r = Region.safeParse(value);
  return r.success ? r.data : null;
};

/** The region shown and used: the setting when there is one, else the default for the address. */
export function regionOf(t: RegionTarget & { region?: Region | null | undefined }, hostingCountry: string | null | undefined): { region: Region; regionAuto: boolean } {
  const set = storedRegion(t.region);
  return set ? { region: set, regionAuto: false } : { region: defaultRegion(t, hostingCountry), regionAuto: true };
}
