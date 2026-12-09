/**
 * Addresses that may carry a credential in their path or query (a Slack or Teams webhook URL is the secret, an API
 * may take its key as a parameter). Roles that may not change them see only where they point.
 */

/** scheme://host:port of an address, for a role that may not see the whole of it; "" when it has none. */
export function originOnly(url: string): string {
  try {
    const origin = new URL(url).origin;
    return origin === "null" ? "" : origin;
  } catch {
    return "";
  }
}

/** The address as `whole` allows: all of it, or only its origin. */
export const shownAddress = (url: string, whole: boolean): string => (whole ? url : originOnly(url));
