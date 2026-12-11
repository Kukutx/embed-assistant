# Website integration

How to add the chat to a website, and test it before visitors see it. For whoever edits the site: a web team, a site editor with access to the templates, or the supplier who manages the site. Most of it is copy and paste; the parts that need a developer are marked.

Contents: [What you need](#what-you-need) · [Add the code](#1-add-the-code) · [PHP sites](#php-sites) · [Options](#options-on-the-page) · [Page context](#page-context) · [Signed-in users](#signed-in-users) · [Content Security Policy](#content-security-policy) · [Cookie banner, stacking, position](#cookie-banner-stacking-and-position) · [Test before going live](#test-before-going-live) · [Older code](#pages-with-the-code-of-an-older-version) · [Removing it](#removing-it)

## What you need

From the console administrator:

1. **The code** from **Deploy → Widgets → Embed**. It looks like this, with your server address and widget id:

   ```html
   <script src="https://assistant.example.com/widget/loader.js" data-widget-id="wgt_…" async></script>
   ```

2. **Your site's address in the widget's Allowed websites** (**Widgets → Edit**). Write it as protocol and domain only, for example `https://www.example.com`, without a page path. Add every address where the chat must appear: with and without `www` if both work, and the test or staging site. If the address is missing, the chat simply does not appear.

3. Only if the chat is for signed-in users: the widget's **identity secret** and a developer (see [Signed-in users](#signed-in-users)).

## 1. Add the code

Paste the code just before `</body>` on every page where the chat should appear. Usually that means the site's common footer or template, once. In a content management system, use its "custom code", "footer scripts" or similar setting.

```html
    …
    <script src="https://assistant.example.com/widget/loader.js" data-widget-id="wgt_…" async></script>
  </body>
</html>
```

That is all. The button appears at the bottom right; the chat window loads the first time a visitor opens it, so the page does not slow down. The chat lives in its own isolated area of the page: your site's styles do not change it, and it does not change your site.

Look, start screen, language and features are set in the console, not in the code, so administrators can change them without touching the site.

## PHP sites

For sites built in PHP, the helper `m_ai_a.php` in [examples/php](../../../examples/php/) prints the code safely, taking the options from your own settings or database. Copy the file into your project, then in the page template, before `</body>`:

```php
<?php require_once __DIR__ . '/m_ai_a.php'; ?>
<?php ga_widget(
    [
        'widgetId' => 'wgt_…',
        'locale'   => 'en',
        'offsetY'  => 96,        // keeps the button above a "back to top" button
        'storage'  => 'session', // shared computers: forget the conversation when the tab closes
    ],
    'https://assistant.example.com/widget/loader.js',
    $cspNonce ?? null            // the page's CSP nonce, if the site uses one
); ?>
```

The options are those listed below, written in camelCase (`data-offset-y` becomes `offsetY`). Requires PHP 7.1 or later.

## Options on the page

You can add attributes to the script tag. An attribute on the page wins over the setting saved in the console, so use them only when a page needs something different.

| Attribute | What it does | Example |
| --- | --- | --- |
| `data-locale` | Language of the chat's buttons and messages; otherwise the widget's default language (the one the console's texts are written in), then the page's language (`<html lang>`), then the visitor's browser language (answers always follow the language the visitor writes in) | `data-locale="en"` |
| `data-position` | Side of the button | `data-position="bottom-left"` |
| `data-preset` | Style: `default`, `institutional`, `minimal`, `rounded` | `data-preset="institutional"` |
| `data-accent-color` | Main color, or `auto` to take your site's brand color | `data-accent-color="#0f766e"` |
| `data-z-index` | Stacking order of the button (see [below](#cookie-banner-stacking-and-position)) | `data-z-index="1000"` |
| `data-z-index-open` | Stacking order of the open chat (see [below](#cookie-banner-stacking-and-position)) | `data-z-index-open="2000"` |
| `data-offset-x`, `data-offset-y` | Distance in pixels from the side and the bottom (0 to 400) | `data-offset-y="96"` |
| `data-storage` | `session`: forget the conversation when the tab closes (shared computers) | `data-storage="session"` |
| `data-open` | Open the chat when the page loads (for a help page) | `data-open` |
| `data-launcher="false"` | No floating button: open the chat from your own button with `MAiA.open()` | |
| `data-target` | Show the chat inside an element of the page instead of a floating window | `data-target="#help"` |
| `data-page-context="false"` | Do not send the page address and title with questions | |

The full list, for developers, is in the main [README](../../../README.md#embed-it) and in [theming](../../theming.md).

Your own button that opens the chat, or asks a question:

```html
<button type="button" onclick="MAiA.open()">Ask the assistant</button>
<button type="button" onclick="MAiA.ask('How do I reset my password?')">Forgot your password?</button>
```

## Page context

With each question the chat sends the **address of the page** and its **title**, so the assistant knows where the visitor is. The address is kept without its query string (the part after `?`, which often holds record numbers or tokens). Avoid personal data in the page path itself.

A developer can add a few labels that help the assistant, for example the section of the site:

```html
<script>
  window.MAiA = window.MAiA || [];
  MAiA.push(["setContext", { attributes: { section: "billing", plan: "business" } }]);
</script>
```

Up to 20 labels, short text values. Never put names, e-mail addresses, tax codes or other personal data in them: they are stored with the conversation and sent to the AI model. To send no address or title at all, add `data-page-context="false"` to the script tag.

## Signed-in users

Needed in two cases:

- the widget is set to **Only people signed in to the site** (**Widgets → Edit → Who can use the assistant**), or
- some knowledge is reserved to signed-in users or to groups (access tags other than `public`).

How it works: your site already knows who is signed in. A small function on your **server** creates a short-lived signed token for that person; the chat asks for it and sends it to the assistant. The token is signed with the widget's **identity secret**, shown once when the widget was created (an administrator can create a new one with **Rotate secret**).

**For developers.** Three rules:

1. The identity secret stays on the server. It must never appear in the page, in JavaScript or in a public repository.
2. The token is an HS256 JWT with `sub` (your user id, required), `exp` (expiry, at most one hour ahead, required) and, optionally, `name` and `groups` (access groups in lowercase).
3. The page tells the chat how to get the token, and tells it again when the user signs out.

In the page (on every page, after the user has signed in):

```html
<script>
  window.MAiA = window.MAiA || [];
  MAiA.push(["identify", async () => {
    const res = await fetch("/api/assistant-token", { credentials: "include" });
    return res.ok ? res.text() : null; // null = not signed in
  }]);
</script>
```

On sign-out, call `MAiA.identify(null)`. Changing identity starts a new conversation, so nobody sees someone else's chat.

A token endpoint in plain PHP, for example `/api/assistant-token`, reading the user from your session (adapt the two marked lines):

```php
<?php
// Returns a token for the signed-in user, or 401 when nobody is signed in.
session_start();
$userId = $_SESSION['user_id'] ?? null;                 // adapt: your session's user id
if ($userId === null) { http_response_code(401); exit; }
$secret = getenv('ASSISTANT_IDENTITY_SECRET');          // adapt: where you keep the identity secret

function ga_b64url($data) { return rtrim(strtr(base64_encode($data), '+/', '-_'), '='); }
$now = time();
$head = ga_b64url(json_encode(['alg' => 'HS256', 'typ' => 'JWT']));
$body = ga_b64url(json_encode(['sub' => (string) $userId, 'iat' => $now, 'exp' => $now + 600]));
$sig  = ga_b64url(hash_hmac('sha256', "$head.$body", $secret, true));

header('Content-Type: text/plain');
header('Cache-Control: no-store');
echo "$head.$body.$sig";
```

Examples for Node.js, Python, Go, Java, C#, Ruby and Rust are in [identity](../../identity.md) and in [examples/token-endpoint](../../../examples/token-endpoint/).

What visitors see with **Only people signed in to the site**:

- signed in: the chat as usual;
- not signed in: the button still shows; opening it shows "To use the assistant, sign in to the site." (or your own message) and, if the administrator set a sign-in page, a **Sign in** button that opens it in the same tab. There is no box to type in.

## Content Security Policy

If your site sends a Content Security Policy header, allow the assistant server (replace the address with yours):

```text
script-src  'self' https://assistant.example.com
connect-src 'self' https://assistant.example.com
img-src     'self' blob:
```

- If the widget's icon is the **Organization logo**, add the assistant server to `img-src` (`img-src 'self' blob: https://assistant.example.com`): the logo comes from there. If the administrator chose an **Image at an address**, add that image's host instead, and the host of the **Moving image** if one is set. When the policy blocks the image, the chat shows its built-in icon (a blocked moving image leaves the still one).
- Current browsers need nothing in `style-src` for the chat, and no `'unsafe-inline'`.
- If your policy uses nonces, put the nonce on the script tag (`nonce="…"`); the chat uses it for what it loads. Old browsers without "constructed stylesheets" also need that nonce in `style-src`.

Details for developers: [security](../../security.md#host-pages-and-content-security-policy).

## Cookie banner, stacking and position

- **Cookies.** The chat sets no cookies. It keeps a few items in the browser's local storage, under keys that start with `m-ai-a:` (those of the project's former name, before 1.0.45, are moved there once): a random visitor id, a short-lived session token, a mark of whose items these are, the id of the open conversation and the notices shown in it, the privacy-notice acknowledgement, the language chosen in the chat, the state of a request for a person and of an answer being written; in the tab's session storage, a note that the hint next to the button was shown. They let the visitor find their conversation again; the full list, with what each is for and how long it is kept, is in [privacy](privacy-and-data.md#in-the-visitors-browser). Most sites list them as strictly necessary items in their cookie policy rather than asking for consent: decide it with your data protection officer. With `data-storage="session"` they are deleted when the tab closes (the record of steps run in the page stays until the chat loads again after an hour).
- **The cookie banner must stay on top.** If the chat button covers the banner, or a menu covers the chat, set a stacking order: **Widgets → Edit → Stacking order (z-index)**, or `data-z-index` on the page, lower than the banner's and higher than your fixed header. The `institutional` style uses 1035, which sits above typical sticky headers and below menus, modals and cookie banners of Bootstrap-based sites. Without a value, the chat is above everything.
- **The open chat stays on top.** Once a visitor opens it, the chat is above accessibility tools and cookie banners, whatever the button's stacking order, so their buttons and tooltips do not cover it. If something on your site must stay above the open chat, set **Widgets → Edit → Stacking order of the open chat (z-index)**, or `data-z-index-open`, lower than that element's.
- **Other floating buttons.** If the chat button overlaps a "back to top" button, a chatbot of another service or an accessibility tool, move it with **Distance from the side** and **Distance from the bottom** (or `data-offset-x` / `data-offset-y`), for example 96 pixels from the bottom. A distance from the side applies on phones too, where it moves the button towards the middle of the screen: to keep it for wide screens only, set it in your stylesheet instead: `@media (min-width: 768px) { [data-m-ai-a] { --ga-offset-x: 96px } }`.
- **Printing.** The chat is hidden when a page is printed.

## Test before going live

Test first on a test or staging site whose address is in **Allowed websites**, then on the live site. Before that, technical support can check the server from their own computer with the [deployment check](../../operations.md#checking-a-deployment): among other things, it confirms that the site is in **Allowed websites** and that answers reach the browser word by word.

1. The button appears on the pages where it should, and nowhere else.
2. A question gets an answer that appears word by word, with numbered sources that open the right pages.
3. **Talk to a person** (if enabled) shows the message, and the request appears in the console **Inbox**.
4. The privacy notice link at the bottom of the chat opens your notice.
5. The site's layout does not change: menus, footer, cookie banner and other floating buttons are all usable and not covered.
6. On a phone: the chat opens full screen, and the phone's **Back** button closes it.
7. With the keyboard alone: Tab reaches the button, Enter opens it, Esc closes it. At 200% zoom it is still usable.
8. The browser's developer console (F12) shows no errors from the chat, and no Content Security Policy violations.
9. With **Only people signed in to the site**: signed out you see the sign-in message; signed in you can chat; after signing out the sign-in message comes back.

Then tell the console administrator the date of going live, so they watch the **Overview** and the **Inbox** in the first days.

## Pages with the code of an older version

Before 1.0.45 the names were different. Until 1.0.48 at the earliest the old ones still work, except the class names inside the chat (last row), so most pages need no change now; switch to the new ones when you next edit them:

| Before 1.0.45 | Now |
|---|---|
| `window.EmbedAssistant`, `window.EmbedAssistantConfig`, the event `embed-assistant:loaded` | `window.MAiA`, `window.MAiAConfig`, `m-ai-a:loaded` | <!-- alias until 1.0.48 -->
| `[data-embed-assistant]`, `data-ea-*`, `--ea-*` in the site's stylesheet | `[data-m-ai-a]`, `data-ga-*`, `--ga-*` ([theming](../../theming.md)) | <!-- alias until 1.0.48 -->
| `embed_assistant.php` and `ea_widget(...)` | `m_ai_a.php` and `ga_widget(...)` | <!-- alias until 1.0.48 -->
| `EA-Signature`, `EA-User-Id`... checked by your backend | `GA-Signature`, `GA-User-Id`... ([tools](../../tools.md)) | <!-- alias until 1.0.48 -->
| Class names inside the chat (`ea-*`), used by a script or an end-to-end test | `ga-*`, with **no alias**: switch now. They were never meant to be used; style the chat with the `--ga-*` tokens and `data-ga-*` variants ([theming](../../theming.md)) | <!-- renamed in 1.0.45, no alias -->

Conversations kept in visitors' browsers carry over by themselves. The address `/widget/loader.js` and the `data-*` options of the script tag did not change.

## Removing it

To stop the chat for a while without touching the site (an incident, a source giving wrong answers), the console administrator can **Pause** the widget (**Widgets → Pause**). With **Hide the chat** the button no longer appears on pages loaded from then on, within a minute (a visitor still waiting for a person's reply keeps it), and the browser console (F12) shows no error: when the button is missing and F12 is clean, ask whether the widget is paused. A button of your own that calls `MAiA.open()` opens the chat on the paused message. With **Show a notice instead** the chat says "The assistant is paused for now. Please try again later." Leave the code on the site: **Resume** brings the chat back within a minute ([pause the chat](admin-guide.md#pause-the-chat)).

To remove it for good, delete the script tag (or the `ga_widget(...)` call). The chat disappears at the next page load. Conversations stay in the console until the retention period deletes them.
