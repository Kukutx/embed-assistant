<?php
/**
 * embed-assistant for PHP pages: prints the widget's options and its loader.
 *
 *   require_once __DIR__ . '/embed_assistant.php';
 *   ea_widget(['widgetId' => 'wgt_...', 'preset' => 'institutional'], 'https://assistant.example.com/widget/loader.js', $nonce);
 *
 * Safe to include more than once. Requires PHP 7.1 or later.
 */

if (!function_exists('ea_widget')) {
    /**
     * Prints window.EmbedAssistantConfig and the loader script tag.
     *
     * @param array       $cfg   Widget options: widgetId (required), locale, preset, zIndex, offsetX, offsetY, storage...
     * @param string      $src   URL of loader.js on the assistant server.
     * @param string|null $nonce The page's CSP nonce, if it has one: put on both scripts, the widget reuses it for its styles.
     */
    function ea_widget(array $cfg, string $src, ?string $nonce = null): void
    {
        // <, >, &, ' and " become \u escapes: no value can close the script or break out of the JSON.
        // Invalid UTF-8 (e.g. Latin-1 text from an old database) becomes U+FFFD instead of failing.
        $json = json_encode(
            (object) $cfg,
            JSON_HEX_TAG | JSON_HEX_AMP | JSON_HEX_APOS | JSON_HEX_QUOT | JSON_INVALID_UTF8_SUBSTITUTE
        );
        if ($json === false) {
            trigger_error('ea_widget: options are not encodable as JSON: ' . json_last_error_msg(), E_USER_WARNING);
            return;
        }
        $attr = static function (string $value): string {
            return htmlspecialchars($value, ENT_QUOTES | ENT_SUBSTITUTE | ENT_HTML5, 'UTF-8');
        };
        $nonceAttr = $nonce !== null && $nonce !== '' ? ' nonce="' . $attr($nonce) . '"' : '';

        echo '<script' . $nonceAttr . '>window.EmbedAssistantConfig = ' . $json . ";</script>\n";
        echo '<script src="' . $attr($src) . '"' . $nonceAttr . " async></script>\n";
    }
}
