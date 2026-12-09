import { describe, expect, it } from "vitest";
import { opensNewTab, webUrl } from "../src/links.js";

const PAGE = "https://www.comune.example.com/servizi/anagrafe?id=42";

describe("webUrl", () => {
  it("resolves relative addresses against the page", () => {
    expect(webUrl("/segnalazione_disservizio", PAGE)).toBe("https://www.comune.example.com/segnalazione_disservizio");
    expect(webUrl("orari", PAGE)).toBe("https://www.comune.example.com/servizi/orari");
    expect(webUrl("//pagopa.example/pay", PAGE)).toBe("https://pagopa.example/pay");
    expect(webUrl("  https://sol.example.com/bacheca.php  ", PAGE)).toBe("https://sol.example.com/bacheca.php");
  });

  it("keeps only http(s) and mailto", () => {
    expect(webUrl("mailto:urp@comune.example.com", PAGE)).toBe("mailto:urp@comune.example.com");
    expect(webUrl("javascript:alert(1)", PAGE)).toBeNull();
    expect(webUrl("data:text/html,hi", PAGE)).toBeNull();
    expect(webUrl("tel:+390212345", PAGE)).toBeNull();
    expect(webUrl("", PAGE)).toBeNull();
    expect(webUrl(null, PAGE)).toBeNull();
  });
});

describe("opensNewTab", () => {
  const origin = "https://www.comune.example.com";
  it("same site in this tab, other sites in a new one", () => {
    expect(opensNewTab("https://www.comune.example.com/servizi", origin)).toBe(false);
    expect(opensNewTab("https://sol.comune.example.com/", origin)).toBe(true);
    expect(opensNewTab("http://www.comune.example.com/", origin)).toBe(true);
    expect(opensNewTab("mailto:urp@comune.example.com", origin)).toBe(false);
  });
});
