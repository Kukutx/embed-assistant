# Theming

The widget's look is built from **design tokens** (CSS custom properties), **presets** (named bundles of tokens
and layout variants) and an **accent colour**. Everything can be changed without touching the widget's code, so
the assistant can match any site: a public administration portal, a shop, a SaaS product, an intranet.

## Quick start

```html
<!-- A preset, and the site's own brand colour -->
<script src="https://assistant.example.com/widget/loader.js" data-widget-id="wgt_…"
        data-preset="institutional" data-accent-color="auto" async></script>
```

| Attribute | Values |
|---|---|
| `data-preset` | `default`, `institutional`, `minimal`, `rounded` |
| `data-accent-color` | `#rrggbb`, or `auto` to read the site's brand colour |
| `data-accent-probe` | Element read for the brand colour, as `tag.class.class` (default `.btn.btn-primary`; empty = none) |
| `data-mode` | `light`, `dark`, `auto` |
| `data-z-index` | Stacking order of the button and the hint, `0` to `2147483647` |
| `data-z-index-open` | Stacking order of the open panel, `0` to `2147483647` (default 2147483646, above accessibility and cookie widgets) |
| `data-offset-x`, `data-offset-y` | Distance in px (`0` to `400`) from the side and the bottom of the window |

The same options exist in `window.MAiAConfig` (`preset`, `accentColor`, `accentProbe`, `mode`, `zIndex`,
`zIndexOpen`, `offsetX`, `offsetY`) and, except the probe, in the widget's settings (`theme`). An option on the page wins over
the setting. All embed attributes: [README](../README.md#embed-it).

## Presets

| Preset | Look |
|---|---|
| `default` | Neutral, rounded cards, the panel radius set in the console. |
| `institutional` | Public administration (Bootstrap Italia): header in the brand colour, 4px radii, suggestions as list rows, answers in a box with a coloured rule, feedback as text buttons, author and time under the visitor's messages ("You · 11:39"), headings on the start screen, Titillium Web when the site loads it, else the system font. Reads the brand colour from the site unless an accent is given, and darkens it if white text on it would not reach 4.5:1. z-index 1035. |
| `minimal` | Small radii, light shadows, lighter type. |
| `rounded` | Large radii, soft shadow, the visitor's messages in the brand colour. |

A preset is data only (`packages/widget/src/presets.ts`): tokens, layout variants and a few flags.

| Field | Meaning |
|---|---|
| `tokens`, `dark` | Token values in light and dark mode. |
| `header`, `suggestions`, `messages`, `feedback`, `meta`, `sections` | Layout variants (below). |
| `zIndex` | Stacking order of the button when the generic default (2147483000, above everything) is wrong for the sites it targets. |
| `zIndexOpen` | Stacking order of the open panel. No built-in preset sets it: the default (2147483646) suits every site. |
| `accentFromHost` | Without an explicit accent, read the brand colour from the site. |
| `accessibleAccent` | Darken the accent in small steps until white text on it reaches 4.5:1. |

To add a preset, add an entry to `PRESETS` in `presets-full.ts`; the parts the loader needs before the chat UI
exists (launcher tokens, `zIndex`, the two flags) go in `PRESET_BASE` in `presets.ts`. `zIndexOpen` stays in `PRESETS`:
only the open chat uses it. Then add the name to the protocol (`WidgetPreset`) and the console.

### Why 1035 for `institutional`

Measured on a Bootstrap Italia portal: above the sticky header (1020) and fixed bars (1030), below offcanvas menus
(1040/1045), modals (1050/1055) and cookie banners, which must cover the button. The generic default stays very
high for sites that never set a z-index. Order: `data-z-index` > saved `zIndex` > preset > 2147483000; `0` is a
valid value.

### The open panel

The open panel has its own level, in the same order: `data-z-index-open` > saved `zIndexOpen` > preset >
2147483646. Accessibility and cookie widgets often sit very high (up to 2147483645): they can cover the button, for
a few seconds after each page load (a tooltip) or for good on phones (their buttons and badges). A visitor who
opened the chat wants to see it, so the panel stacks above them in every preset. 2147483646 leaves the maximum
(2147483647) to anything a site must keep above the chat; on a tie, the element later in the page is on top, and
such widgets are usually added after the chat, so a full-page colour filter one adds at 2147483646 still covers
it. The panel's menus and dialogs are inside it and stay above it. On a phone the open panel fills the screen and
the button is hidden; the panel's close button and the phone's Back button close it. An inline chat
(`data-target`) is part of the page and keeps the button's level. To keep a cookie banner or the site's
modals above the open chat, as before 1.0.43, set `zIndexOpen` to the button's level (1035 with `institutional`).

## Accent colour

Order of precedence:

1. `data-accent-color="#…"` (or `accentColor` in `MAiAConfig`);
2. the site's brand colour, with `data-accent-color="auto"` or a preset that asks for it (`institutional`), the
   first found of:
   1. `--ga-brand` on the page's root element (`:root { --ga-brand: #0b5d1e }`): set it to choose explicitly;
   2. `--bs-primary`, `--primary`, `--color-primary`, `--theme-primary`;
   3. the background of a hidden `.btn.btn-primary` element, created once and removed at once (sites that compile
      their colour into Bootstrap's buttons, as Bootstrap Italia themes do). `data-accent-probe` changes the
      selector;
   4. `<meta name="theme-color">`.

   Bootstrap's stock blue `#0d6efd` ("not customised") and near-white colours (a white `theme-color`) are skipped;
3. the colour saved in the console;
4. the default blue.

Text on the accent is near-black or white, whichever has the higher contrast; on the mid tones where neither reaches
4.5:1, such as `#3a8a3f`, it is pure black, which always does. With `accessibleAccent` (institutional) such an accent
is darkened just enough for white text instead. The console's widget form warns when white text on the accent stays
below 4.5:1, or when the accent has less than 3:1 against the dark theme's background (outlines, highlights). Links use the accent, darkened
or lightened until they reach 4.5:1 on every background they are drawn on (the panel and the box of answers, in
light and dark mode).

Reading the site's colour is cheap, so the chat UI reads it again when the panel opens: a site that changes its
theme while the page is open (contrast mode, dark mode) is followed.

## Design tokens

Set any token on the widget's host element from the site's own stylesheet. These rules win over presets and
console settings:

```css
[data-m-ai-a] {
  --ga-font: "Inter", system-ui, sans-serif;
  --ga-radius: 10px;
  --ga-header-bg: #0b3d91;
  --ga-header-fg: #ffffff;
  --ga-offset-x: 80px; /* leave room for another floating button */
}
```

A side offset (`--ga-offset-x`, `data-offset-x`) applies on phones too, where 96px puts the button near the middle
of the screen. Keep it for wide screens with a media query in the site's stylesheet, instead of `data-offset-x`:

```css
@media (min-width: 768px) { [data-m-ai-a] { --ga-offset-x: 96px } }
```

| Group | Tokens |
|---|---|
| Colour | `--ga-accent`, `--ga-accent-text`, `--ga-accent-link`, `--ga-focus`, `--ga-focus-halo`, `--ga-composer-focus` (border of the text box while it has focus; default `--ga-focus`), `--ga-bg`, `--ga-fg`, `--ga-muted`, `--ga-faint`, `--ga-border`, `--ga-surface`, `--ga-surface-2`, `--ga-code-bg`, `--ga-danger`, `--ga-shadow` |
| Type | `--ga-font`, `--ga-font-mono`, `--ga-font-size` (on touch screens and phones the text fields use at least 16px, so the page does not zoom in), `--ga-line-height`, `--ga-title-size`, `--ga-title-weight`, `--ga-heading-size`, `--ga-heading-weight`, `--ga-heading-color`, `--ga-label-color`, `--ga-label-weight` |
| Shape | `--ga-radius` (all other radii derive from it: `--ga-radius-sm`, `--ga-radius-md`, `--ga-radius-bubble`, `--ga-radius-input`), `--ga-radius-control`, `--ga-radius-pill`, `--ga-avatar-radius` (header icon on the solid header; round by default) |
| Layout | `--ga-width`, `--ga-max-height`, `--ga-offset-x`, `--ga-offset-y`, `--ga-z-index` (button and hint), `--ga-z-index-open` (open panel), `--ga-launcher-size`, `--ga-gap` |
| Header | `--ga-header-bg`, `--ga-header-fg`, `--ga-header-border`, `--ga-header-button`, `--ga-header-button-hover` |
| Messages | `--ga-user-bg`, `--ga-user-fg`, `--ga-disclaimer-align` |
| Launcher | `--ga-launcher-bg`, `--ga-launcher-fg`, `--ga-launcher-radius`, `--ga-launcher-pill-radius`, `--ga-launcher-border`, `--ga-launcher-shadow` |

`--ga-z-index`, `--ga-z-index-open`, `--ga-offset-x`/`-y`, `--ga-accent`, `--ga-accent-text` and `--ga-focus-halo` are
written from the settings above; a site rule on `[data-m-ai-a]` still wins. `--ga-focus-halo` is the second tone of the
focus ring (white or near-black, whichever stands out from `--ga-focus`): the ring stays visible on any
background, a coloured footer included. If you change `--ga-focus`, set `--ga-focus-halo` too.

Dark mode has its own values for the colour tokens: target `[data-m-ai-a][data-ga-scheme=dark]`.

Before 1.0.45 the tokens were `--ea-*`, the host element `[data-embed-assistant]` and the variants `data-ea-*`.
Until 1.0.48 at the earliest the widget still reads each `--ea-*` token where no `--ga-*` one is set, and the host
element carries both attribute names, so a site's stylesheet keeps working; switch it to the new names. The classes
inside the widget changed from `ea-*` to `ga-*` in 1.0.45 with no alias: a script or test that selects them must switch.

## Layout variants

Attributes on the host element, set from the saved theme when it has a value, else from the preset. A site can
style them with its own CSS selectors, e.g. `[data-m-ai-a][data-ga-header=solid]`.

| Attribute | Values | Saved theme field |
|---|---|---|
| `data-ga-scheme` | `light`, `dark` | `mode` |
| `data-ga-header` | `plain` (default), `solid` (header in the brand colour) | |
| `data-ga-suggestions` | `cards` (default), `list` (rows with a divider) | |
| `data-ga-messages` | `bubble` (default), `boxed` (answers in a box with a coloured rule) | |
| `data-ga-feedback` | `icons` (default), `text` (text buttons) | `feedbackStyle` |
| `data-ga-meta` | `none` (default: the time under the visitor's messages), `name-time` ("You · 11:39"). In both, every message has a muted line under it: "Name · AI · 11:39" under the assistant's answers, "● Marco · 11:39" under replies by people on the team | `messageMeta` |
| `data-ga-sections` | `false` (default), `true` (headings on the start screen) | `sections` |

The host element also carries `lang` (the language of the button and the hint, see [Languages](#languages)) and `data-m-ai-a`.
In code: `resolveVariants(state)` in `theme.ts` returns the same values; the comment at the top of that file is the
reference.

## Start screen and header

Saved per widget (console, or `theme` in the admin API). Empty or absent means the preset's default.

| Field | Meaning |
|---|---|
| `subtitle` | A line under the title in the header (up to 80 characters). |
| `intro` | A paragraph under the greeting (up to 300 characters). |
| `suggestionsTitle`, `linksTitle` | Headings over the suggested questions and the links, instead of the built-in "Frequently asked questions" / "Online services" in the visitor's language (up to 60 characters). |
| `icon`, `iconUrl` | Icon of the button and the header: `chat` (default), `help`, `support`, `sparkle`, or `brand` for the organization's logo from the console look, served by the assistant server ([api.md](api.md#widget-icon)); `iconUrl`, a square image at an `https://` address. An image that cannot be loaded shows the built-in icon. An image on another host is requested from that host on every page view, which sees the visitor's IP address; the built-in icons and the logo make no request to another host. |
| `links[].icon` | Icon of a link: `link` (default), `doc`, `calendar`, `user`, `alert`, `phone`, `mail`, `pin`. |
| `privacyUrl` | The privacy notice, linked in the footer. Not the same as `notice` / `noticeUrl`, which is an announcement. |
| `privacyAck` | `{ enabled, texts, reaskDays, alsoBefore }`: visitors acknowledge the privacy notice before their first question or file, in a short block above the input box (not a consent); `alsoBefore` (`conversation`, `search`; none by default) asks for it before a new conversation or a search too. Needs `privacyUrl`. See [api.md](api.md#privacy-acknowledgement). |
| `feedbackStyle`, `messageMeta`, `sections` | Layout variants (above). |
| `zIndex`, `zIndexOpen`, `offsetX`, `offsetY` | Stacking and position (above); an embed option wins. |

## Button styles and hints

Saved per widget since 1.0.47 (console: *Icon of the button and the header* and the hint fields; or `theme` in the
admin API). There is no page attribute for them. A widget that sets none of them looks and behaves as before, and its
page loads nothing more; a value that changes nothing counts as not set, and the server leaves it out of the public
config: the size 56, the hint once, no hover, a moving image without a still one, the round style without a button text
in any language, the pill with one in every language, the hint on hover without a hint message in any language, and
the rotating hint while there is no suggested question to show (the hint message then shows once, as before). While
the widget is paused, the hint settings count as not set (no hint shows then); while it is hidden, all five do. So the
hint on hover needs a hint message saved with the widget (a page's `data-teaser` alone does not turn it on), and a
page's own button text (`data-launcher-label`) makes the button a pill, or round when empty, as before, whatever the
other languages hold: in the visitor's language the pill with a saved button text, or the round style without one,
counts as not set.
A widget that sets one of them loads one small extra file next to the chat UI (`launcher.<hash>.js`, about 6 KB
compressed) once the config is read, and shows the button when it is there, 3 seconds at most: after that, or if the
file does not load (a Content Security Policy that does not allow it, a network error), that page view shows the button
and the hint as without these settings, and a file that comes later is ignored.

| Field | Meaning |
|---|---|
| `launcherStyle` | `icon`: round, the button text only names it. `pill`: the icon and the button text (without one, the built-in name in the visitor's language). `avatar`: the image (`iconUrl`) fills a round button, with a ring in the accent colour; an image that is not square shows whole, its corners too, inside the ring, on white. `avatar-capsule`: the round image with the button text in a bubble beside it (on two lines at most where the screen is narrow). The image stays in the window's corner, also on a right-to-left page, the bubble on its page side. Absent: as before, round, or a pill when there is a button text. With every style the hint shows above the button, as before, and the button text and each line of the hint run in the direction of their own text (an Italian hint on a right-to-left page ends with its question mark on the right). |
| `launcherSize` | `56` (as without it), `64` or `72` px. Sets `--ga-launcher-size`. |
| `teaserMode` | `once` (as without it): the hint message once per tab. `rotate`: the hint message, then the assistant's suggested questions in the visitor's language (at most 6; while only quotes answer, those the sources answer), 4 seconds each, then 8 seconds without, at most three rounds, on the first page of the tab only (a reload too keeps the button still; a new tab rotates again). The hint keeps the size of its longest line while the lines change. A line stays while the pointer is on the hint or the focus is in it, and while a hint shown on hover or focus is there. A question in the hint is described to screen readers as sent to the virtual assistant when pressed. A click on the hint message opens the chat; a click on a question asks it, as `MAiA.ask()`; either way the hint goes at once, for the rest of the tab. With fewer than two lines nothing rotates: the one line shows once, as with `once` (the hint message, or a question alone without one). A widget for signed-in people only shows the hint message alone. |
| `teaserOnHover` | `true`: the hint message also shows while the pointer is on the button or the button has keyboard focus, also on later pages of the tab; it stays while the pointer is on the button or the hint or the focus on the button, and goes a second after they leave, or with Esc. Closed with its ×, from the keyboard, the mouse, a touch or a screen reader alike, it shows again only when the pointer comes onto the button again or the button gets the focus again. A touch does not show it. |
| `iconUrlAnimated` | The same picture as `iconUrl`, moving (an `https://` address, for example an animated WebP that plays once). Shown in place of the still image for the first 5 seconds after the page loads, while the hint rotates and on hover; the still image otherwise. Without `iconUrl` it is not used. |

Motion stops by itself or with one action ([WCAG 2.2.2](https://www.w3.org/WAI/WCAG22/Understanding/pause-stop-hide)):
what starts by itself happens once in a tab. Once a hint has shown (the rotation's first line, or the single hint), or
the hint's × (or Esc while the focus is in the widget) or opening the chat ended it, later pages of the tab show the
still button, without the rotation or the moving image; the hint's × and opening the chat also end them on the page.
With the system setting to reduce motion, nothing moves: the hint message shows once, still, and the moving image is
never loaded. A rotating hint is not announced to screen readers line by line; the single hint of `once` is, as before.
With these settings, a hint closed from the keyboard with the focus in it (its × with Enter, Space or a screen reader,
or Esc) gives the focus to the button, without the greeting on focus, as closing the chat does; closed with a click, it
leaves the focus as before.
No hint shows, with these settings or without them, while the widget is paused (it would invite a question the chat
does not answer), on a page that opens the chat at load (`data-open`, `MAiAConfig.open`), or on a page that sets an
empty hint (`data-teaser=""`, `MAiAConfig.teaser: ""`): that page's way to show no hint at all, the rotation and the
hint on hover included.

## Languages

The widget's own texts (buttons, labels, notices) exist in eight languages: `en`, `it`, `zh`, `es`, `fr`, `de`,
`ja`, `pt`. English is in the chat UI file. Each other language is a file next to it, `i18n/<code>.json`, fetched
only for the language in use: the loader asks for it together with the chat UI, so the panel opens in that
language. If the file cannot be read, the widget's own texts are in English; nothing else changes.

The texts written in the console (greeting, suggested questions, links, notice…) can have versions in other
languages (`texts` in the [API](api.md)). Without versions the widget behaves as before: one set of texts, the
interface in the first language of the order in [configuration](configuration.md) that it has. With versions:

- **Languages offered:** the language of the main texts and each language with a version that the widget has
  texts for.
- **Which one:** the first offered of the visitor's choice, `data-locale`, the page's `<html lang>`, the browser's
  languages, then the main texts' language. A site whose `<html lang>` is wrong sets `data-locale`; a visitor uses
  the menu.
- **The menu:** the header's ⋯ menu gets a "Language" group, each language named in its own words ("Italiano",
  "English"), the one in use checked. Choosing one shows the interface and the start screen in it at once; a
  conversation on screen stays as it is. The choice goes with each question (the page context's `locale`) and is
  kept in the browser as `m-ai-a:<widgetId>:lang`, where the widget keeps the conversation (local or
  session storage), and dropped with the visitor's other data when someone else signs in or the visitor signs out.
- **Texts:** each field of the version, or the main text without one. Suggested questions only in their own
  language (a question in another language would bring an answer in that language); links are replaced as a
  whole.
- **The page still wins:** `data-launcher-label`, `data-teaser` and `MAiAConfig.strings` stay over the
  saved texts.

The host element's `lang` follows the language in use. Hosting the widget files yourself (a CDN): copy the whole
`dist/` folder, `i18n/` included; have the CDN send `Access-Control-Allow-Origin` for these files (`*`, as the
server does, or each embedding site's origin), because the chat UI and the language files are read from the site's
page in CORS mode (without it the chat UI does not load and the interface stays English); and allow their origin in
the page's `connect-src` as well as `script-src` ([security](security.md#what-a-pages-csp-must-allow)).

A new interface language is a file `packages/widget/src/i18n/<code>.ts` (`satisfies Strings`, so a missing text
fails the build), its line in `i18n/index.ts`, and the loader's two texts (the button's name, the hint's close
label) in `i18n/launcher.ts`, which the build also asks for. The server needs its own file too (its
`i18n/languages/`); a test checks that the lists agree.

## Fonts

The widget never downloads fonts (no third-party requests, no GDPR question). `--ga-font` lists the families
to use; a family is used when the site has loaded it (for example Titillium Web on Italian PA sites), otherwise
the next one applies. Every preset ends with the system font (`system-ui`, then each platform's own and CJK fonts).

## Stylesheets

All widget CSS lives in its Shadow DOM, written as constructed stylesheets (`adoptedStyleSheets`), so a strict
Content Security Policy does not block it; older browsers get `<style>` elements with the page's nonce. Code that
adds CSS uses `setStyle(root, name, css, first?)` from `theme-base.ts`: one sheet per name, replaced in place;
the sheet written last wins, `first` puts base styles before everything else. Sheets in use: `base` (chat UI
styles, first), `launcher` and `base-theme` (loader), `theme` (full theme, last). Details:
[security.md](security.md#host-pages-and-content-security-policy).

## Development notes

- `packages/widget/test/theme.test.ts` checks that every token used has a default, that presets only set
  declared tokens, the colour and contrast rules, the accent and z-index precedence, the variants and the
  stylesheet helper; `loader.test.ts` the embed options and hostile pages; `client.test.ts` the storage;
  `i18n.test.ts` the language files, the choice of language and the texts of each language.
- In DevTools, select the `[data-m-ai-a]` element: its attributes show the variants, and
  `$0.shadowRoot.adoptedStyleSheets` the stylesheets by name (`gaName`).
- The server keeps the widget files in memory: after `pnpm --filter @m-ai-a/widget build`, restart the
  server (`docker compose restart server`) to serve the new build.
