# PHP

[`embed_assistant.php`](embed_assistant.php) prints the widget on any PHP page (plain PHP, Laravel, WordPress,
Drupal, a CMS template):

```php
<?php require_once __DIR__ . '/embed_assistant.php'; ?>
...
<?php ea_widget(
    [
        'widgetId' => 'wgt_…',
        'preset'   => 'institutional',
        'locale'   => 'it',
        'offsetY'  => 96,        // clear the site's "back to top" button
        'storage'  => 'session', // shared computers: forget the conversation when the tab closes
    ],
    'https://assistant.example.com/widget/loader.js',
    $cspNonce ?? null            // the page's CSP nonce, if it has one
); ?>
```

It writes `window.EmbedAssistantConfig` and the loader `<script>`, so options can come from your own settings or
database without building HTML by hand. The options are those of the `data-*` attributes, in camelCase
(see the [README](../../README.md#embed-it) and [docs/theming.md](../../docs/theming.md)).

- The JSON is encoded with `JSON_HEX_TAG | JSON_HEX_AMP | JSON_HEX_APOS | JSON_HEX_QUOT`, so a value such as
  `</script>` cannot end the script, and with `JSON_INVALID_UTF8_SUBSTITUTE`, so text in another encoding does not
  make the widget disappear.
- `$src` and the nonce are HTML-escaped.
- With a nonce, both scripts carry it and the widget uses it for its styles where needed
  (CSP: [docs/security.md](../../docs/security.md#host-pages-and-content-security-policy)).
- The function is defined once even if the file is included twice.
