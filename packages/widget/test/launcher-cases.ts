/**
 * Widgets without the button settings of 1.0.47, and how their button and hint are on the page (markup, host
 * attributes, styles): those of 1.0.46 are in fixtures/loader-1.0.46.json, written from these cases on that code.
 */
export const OLD_CASES: Record<string, { theme: Record<string, unknown>; attrs?: Record<string, string>; defaultLocale?: string | null; texts?: Record<string, unknown> }> = {
  defaults: { theme: { accentColor: "#2563eb", position: "bottom-right" } },
  "label and hint": { theme: { accentColor: "#305631", position: "bottom-right", launcherLabel: "Chiedi a noi", teaser: "Domande sui servizi?", teaserDelay: 0 }, defaultLocale: "it" },
  "institutional, square, logo, left": {
    theme: { preset: "institutional", accentColor: "#0066cc", position: "bottom-left", launcherShape: "square", icon: "chat", iconUrl: "https://www.example.org/logo.png", teaser: "Hai domande?", teaserDelay: 0 },
  },
  "dark, help icon, offsets, version": {
    theme: { accentColor: "#ffcc00", mode: "dark", position: "bottom-right", icon: "help", offsetX: 32, offsetY: 96, zIndex: 1200, launcherLabel: "Aiuto", teaser: "Ciao!", teaserDelay: 0 },
    defaultLocale: "it",
    attrs: { "data-locale": "en" },
    texts: { en: { launcherLabel: "Help", teaser: "Hello!" } },
  },
};

/** The widget on the page: the host's attributes, the markup in its shadow root and its style sheets, in order. */
export function snapshot(widgetId: string): string {
  const host = document.querySelector<HTMLElement>("[data-m-ai-a]")!;
  const attrs = [...host.attributes].map((a) => `${a.name}=${a.value.replaceAll(widgetId, "WIDGET")}`).join(" ");
  const root = host.shadowRoot!;
  const sheets = root.adoptedStyleSheets.map((s) => `${(s as CSSStyleSheet & { gaName?: string }).gaName}: ${[...s.cssRules].map((r) => r.cssText).join("")}`);
  return [attrs, root.innerHTML, ...sheets].join("\n");
}
