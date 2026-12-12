/**
 * All widget CSS lives in the Shadow DOM, so host page styles cannot leak in or out.
 *
 * Theming: every visual decision is a design token (a CSS custom property) with its default on :host.
 * Presets (presets.ts) and saved theme settings replace tokens through a separate :host rule; host pages can
 * override any token with `[data-m-ai-a]{--ga-…:…}`, which wins because outer rules beat :host.
 * Structural variants are host attributes: data-ga-header (plain|solid), data-ga-suggestions (cards|list),
 * data-ga-messages (bubble|boxed), data-ga-feedback (icons|text), data-ga-meta (none|name-time),
 * data-ga-sections, data-ga-scheme (light|dark). Docs: docs/theming.md.
 */
import { DEFAULT_Z_INDEX_OPEN, SYSTEM_FONT } from "./presets.js";

export const STYLES = /* css */ `
:host{all:initial;
  /* colour */
  --ga-accent:#2563eb;--ga-accent-text:#fff;--ga-accent-link:#1d4ed8;--ga-focus:var(--ga-accent-link);
  --ga-bg:#ffffff;--ga-fg:#16181d;--ga-muted:#5f6672;--ga-faint:#6b7280;--ga-border:#e4e6ea;--ga-surface:#f3f4f6;
  --ga-surface-2:#f8f9fa;--ga-code-bg:#f3f4f6;--ga-danger:#b42318;--ga-scroll:rgba(16,24,40,.22);--ga-scroll-hover:rgba(16,24,40,.38);
  --ga-shadow:0 12px 48px rgba(16,24,40,.18),0 2px 8px rgba(16,24,40,.08);
  /* type */
  --ga-font:${SYSTEM_FONT};
  --ga-font-mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;--ga-font-size:14.5px;--ga-line-height:1.55;
  --ga-font-size-sm:calc(var(--ga-font-size) * .875);--ga-font-size-xs:calc(var(--ga-font-size) * .8);
  --ga-title-size:15px;--ga-title-weight:600;--ga-heading-size:22px;--ga-heading-weight:650;--ga-heading-color:inherit;
  /* shape: every radius derives from --ga-radius, so radius 0 squares the whole widget */
  --ga-radius:16px;--ga-radius-sm:min(8px,var(--ga-radius));--ga-radius-md:min(12px,var(--ga-radius));
  --ga-radius-bubble:min(18px,var(--ga-radius));--ga-radius-input:min(22px,calc(var(--ga-radius) * 1.4));
  --ga-radius-control:50%;--ga-radius-pill:999px;--ga-avatar-radius:50%;--ga-composer-focus:var(--ga-focus);
  /* layout */
  --ga-width:400px;--ga-max-height:680px;--ga-offset-x:20px;--ga-offset-y:20px;--ga-launcher-size:56px;--ga-gap:12px;--ga-z-index:2147483000;--ga-z-index-open:${DEFAULT_Z_INDEX_OPEN};
  --ga-panel-bottom:calc(var(--ga-offset-y) + var(--ga-launcher-size) + var(--ga-gap));
  /* components */
  --ga-header-bg:transparent;--ga-header-fg:inherit;--ga-header-border:var(--ga-border);--ga-header-button:var(--ga-muted);
  --ga-header-button-hover:var(--ga-surface);--ga-label-color:var(--ga-muted);--ga-label-weight:600;--ga-disclaimer-align:center;--ga-user-bg:var(--ga-surface);--ga-user-fg:inherit;
  --ga-launcher-bg:var(--ga-accent);--ga-launcher-fg:var(--ga-accent-text);--ga-launcher-radius:50%;--ga-launcher-pill-radius:26px;--ga-launcher-border:none;
  --ga-launcher-shadow:0 6px 24px rgba(0,0,0,.18),0 2px 6px rgba(0,0,0,.12)}
:host([data-ga-scheme=dark]){--ga-bg:#17181b;--ga-fg:#ececee;--ga-muted:#a4a8b1;--ga-faint:#8e939c;--ga-border:#2c2e33;--ga-surface:#25272c;
  --ga-surface-2:#1e2024;--ga-code-bg:#222429;--ga-shadow:0 12px 48px rgba(0,0,0,.5);--ga-danger:#f97066;
  --ga-scroll:rgba(255,255,255,.2);--ga-scroll-hover:rgba(255,255,255,.34)}
*,*::before,*::after{box-sizing:border-box}
/* The open panel stacks above the button: over accessibility and cookie widgets, which may cover the button. */
.ga-panel{color-scheme:light;z-index:var(--ga-z-index-open);
  position:fixed;bottom:var(--ga-panel-bottom);right:var(--ga-offset-x);width:var(--ga-width);
  height:min(var(--ga-max-height),calc(100vh - var(--ga-panel-bottom) - var(--ga-offset-y)));
  height:min(var(--ga-max-height),calc(100dvh - var(--ga-panel-bottom) - var(--ga-offset-y)));
  display:flex;flex-direction:column;background:var(--ga-bg);color:var(--ga-fg);border:1px solid var(--ga-border);
  border-radius:var(--ga-radius);box-shadow:var(--ga-shadow);overflow:hidden;
  font:var(--ga-font-size)/var(--ga-line-height) var(--ga-font);
  -webkit-font-smoothing:antialiased;text-align:start;opacity:0;transform:translateY(12px) scale(.98);
  transform-origin:bottom right;transition:opacity .16s ease,transform .16s ease,width .2s ease,height .2s ease;pointer-events:none;visibility:hidden}
.ga-panel.ga-left{right:auto;left:var(--ga-offset-x);transform-origin:bottom left}
.ga-panel.ga-open{opacity:1;transform:none;pointer-events:auto;visibility:visible}
.ga-panel.ga-expanded{width:min(760px,calc(100vw - 2 * var(--ga-offset-x)));
  height:calc(100vh - var(--ga-panel-bottom) - var(--ga-offset-y));height:calc(100dvh - var(--ga-panel-bottom) - var(--ga-offset-y))}
.ga-panel.ga-dark{color-scheme:dark}
/* Scrollbars: thin, theme-coloured, no arrow buttons (the system default is a light bar with arrows, also in dark mode). */
.ga-panel ::-webkit-scrollbar{width:10px;height:10px}
.ga-panel ::-webkit-scrollbar-track,.ga-panel ::-webkit-scrollbar-corner{background:transparent}
.ga-panel ::-webkit-scrollbar-button{display:none;width:0;height:0}
.ga-panel ::-webkit-scrollbar-thumb{background:var(--ga-scroll);border-radius:var(--ga-radius-md);border:3px solid transparent;background-clip:padding-box}
.ga-panel ::-webkit-scrollbar-thumb:hover{background:var(--ga-scroll-hover);background-clip:padding-box}
@supports not selector(::-webkit-scrollbar){.ga-panel *{scrollbar-width:thin;scrollbar-color:var(--ga-scroll) transparent}}
/* Full screen on phones and on short viewports (landscape phones, 200% zoom). Keep in sync with FULLSCREEN in app.ts. */
@media (max-width:640px),(max-height:500px){
  .ga-panel,.ga-panel.ga-expanded{inset:0;width:100%;height:100%;border-radius:0;border:0;transform:translateY(16px)}
  .ga-panel.ga-open{transform:none}
  .ga-expand{display:none!important}
}
/* inline mode: fills the host element, sits in the page flow */
.ga-panel.ga-inline,.ga-panel.ga-inline.ga-open{position:relative;inset:auto;z-index:var(--ga-z-index);width:100%;height:100%;min-height:360px;
  border-radius:var(--ga-radius);border:1px solid var(--ga-border);box-shadow:none;transform:none;transition:none}
@media (prefers-reduced-motion:reduce){.ga-panel{transition:none}}
/* The loader hides the whole widget when printing (:host); this keeps the panel out of a printed page with it. */
@media print{.ga-panel{display:none!important}}
.ga-panel [hidden]{display:none!important}
.ga-sr{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}

/* header */
.ga-header{position:relative;display:flex;align-items:center;gap:6px;padding-block:10px;padding-inline:16px 10px;border-bottom:1px solid var(--ga-header-border);min-height:54px;flex:none;background:var(--ga-header-bg);color:var(--ga-header-fg)}
.ga-title{flex:1;min-width:0;display:flex;align-items:center;gap:10px}
.ga-title-text{flex:1;min-width:0;display:flex;flex-direction:column;gap:1px}
.ga-title h2{margin:0;font:inherit;font-weight:var(--ga-title-weight);font-size:var(--ga-title-size);line-height:1.25;letter-spacing:normal;
  overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow-wrap:anywhere}
/* Under the name, in one quiet style: the subtitle (cut if long). */
.ga-title-sub{display:flex;gap:6px;font-size:var(--ga-font-size-xs);line-height:1.3;color:var(--ga-muted)}
/* "Name · IA · 11:39" under answers: plain text, no box. */
.ga-meta b+.ga-ai>[title]::before{content:"·";margin-inline-end:6px}
.ga-ai>[title]{cursor:help}
/* A long subtitle or name in a meta line is cut, never wrapped. */
.ga-subtitle,.ga-meta b{margin:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ga-avatar{width:30px;height:30px;border-radius:var(--ga-radius-sm);background:var(--ga-accent);color:var(--ga-accent-text);display:grid;place-items:center;flex:none;overflow:hidden}
.ga-avatar.ga-avatar-img{background:transparent;border-radius:var(--ga-radius-sm)}
.ga-look-icon{display:grid;place-items:center}
.ga-look-img{display:block;object-fit:contain}
.ga-icon-btn{width:34px;height:34px;border:0;background:transparent;color:var(--ga-muted);border-radius:var(--ga-radius-sm);display:grid;place-items:center;cursor:pointer;padding:0;flex:none}
.ga-icon-btn:hover{background:var(--ga-surface);color:var(--ga-fg)}
.ga-icon-btn[aria-disabled=true]{opacity:.6;cursor:default}
.ga-icon-btn[aria-disabled=true]:hover{background:transparent}
.ga-header .ga-icon-btn{color:var(--ga-header-button)}
.ga-header .ga-icon-btn:hover,.ga-header .ga-icon-btn[aria-expanded=true]{background:var(--ga-header-button-hover);color:var(--ga-header-fg)}
.ga-icon-btn[hidden]{display:none}
button:focus-visible,a:focus-visible,textarea:focus-visible,[tabindex="0"]:focus-visible{outline:2px solid var(--ga-focus);outline-offset:2px}
/* "More" menu in the header (new conversation, history) */
.ga-menu-wrap{position:relative;flex:none;display:flex}
.ga-menu{position:absolute;top:calc(100% + 6px);inset-inline-end:0;z-index:3;min-width:210px;max-width:min(300px,calc(100vw - 24px));padding:4px;
  background:var(--ga-bg);color:var(--ga-fg);border:1px solid var(--ga-border);border-radius:var(--ga-radius-sm);box-shadow:0 8px 28px rgba(16,24,40,.18)}
.ga-menu-item{display:flex;align-items:center;gap:10px;width:100%;padding:9px 10px;border:0;background:none;color:inherit;font:inherit;text-align:start;
  border-radius:max(0px,calc(var(--ga-radius-sm) - 2px));cursor:pointer}
.ga-menu-item:hover,.ga-menu-item:focus{background:var(--ga-surface)}
.ga-menu-item:focus-visible{outline-offset:-2px}
.ga-menu-item svg{flex:none;color:var(--ga-muted)}
/* The language choices: a heading like the other small labels, a check on the one in use */
.ga-menu-item:not([hidden])~.ga-menu-group{margin-top:4px;padding-top:4px;border-top:1px solid var(--ga-border)}
.ga-menu-label{padding:6px 10px 2px;font-size:var(--ga-font-size-xs);line-height:1.4;font-weight:var(--ga-label-weight);color:var(--ga-label-color);text-transform:uppercase;letter-spacing:.04em}
.ga-menu-item[role=menuitemradio] svg{visibility:hidden}
.ga-menu-item[aria-checked=true] svg{visibility:visible;color:inherit}

/* body */
.ga-body{flex:1;min-height:0;overflow-y:auto;overscroll-behavior:contain;scroll-behavior:smooth;padding:16px 16px 8px}
@media (prefers-reduced-motion:reduce){.ga-body{scroll-behavior:auto}}
.ga-welcome{display:flex;flex-direction:column;gap:14px;padding:14px 4px 8px}
.ga-welcome h2{margin:0 0 2px;font-size:var(--ga-heading-size);line-height:1.3;font-weight:var(--ga-heading-weight);letter-spacing:-.015em;color:var(--ga-heading-color);text-wrap:balance}
.ga-welcome h2.ga-long{font-size:calc(var(--ga-heading-size) * .8)}
.ga-intro{margin:-8px 0 0;color:var(--ga-muted)}
.ga-section{display:flex;flex-direction:column;gap:6px}
.ga-section-title{margin:4px 0 0;font-size:var(--ga-font-size-xs);line-height:1.4;font-weight:var(--ga-label-weight);color:var(--ga-label-color);text-transform:uppercase;letter-spacing:.04em}
.ga-section .ga-suggestions{margin-top:0}
.ga-notice{display:flex;align-items:flex-start;gap:10px;padding:12px 14px;border:1px solid var(--ga-border);border-radius:var(--ga-radius-md);
  background:var(--ga-surface-2);color:var(--ga-fg);text-decoration:none;font-size:var(--ga-font-size-sm);line-height:1.45}
.ga-notice>svg:first-child{flex:none;color:var(--ga-accent-link);margin-top:1px}
.ga-notice>svg:last-child:not(:first-child){flex:none;color:var(--ga-faint);margin-inline-start:auto;margin-top:2px}
a.ga-notice:hover{border-color:var(--ga-faint)}
.ga-notice-text{flex:1;min-width:0;overflow-wrap:anywhere}
.ga-links{display:flex;flex-direction:column;gap:8px}
.ga-link-card{display:flex;align-items:center;gap:12px;padding:12px 14px;border:1px solid var(--ga-border);border-radius:var(--ga-radius-md);color:var(--ga-fg);text-decoration:none;background:var(--ga-bg)}
.ga-link-card:hover{background:var(--ga-surface-2);border-color:var(--ga-faint)}
.ga-link-card svg{flex:none;color:var(--ga-accent-link)}
.ga-link-text{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px;overflow-wrap:anywhere}
.ga-link-text b{font-weight:600}
.ga-link-text span{color:var(--ga-muted);font-size:var(--ga-font-size-sm);line-height:1.4}
.ga-suggestions{display:flex;flex-direction:column;gap:8px;margin-top:4px}
.ga-suggestion{text-align:start;font:inherit;color:var(--ga-fg);background:var(--ga-bg);border:1px solid var(--ga-border);border-radius:var(--ga-radius-md);padding:10px 14px;cursor:pointer;display:flex;align-items:center;justify-content:space-between;gap:8px}
.ga-suggestion:hover{background:var(--ga-surface-2);border-color:var(--ga-faint)}
.ga-suggestion svg{flex:none;color:var(--ga-faint)}
.ga-panel[dir=rtl] :is(.ga-suggestion,.ga-link-card,.ga-notice,.ga-source,.ga-help-row,.ga-menu-item,.ga-content a) svg.ga-dir{transform:scaleX(-1)}

.ga-msg{margin:0 0 18px;display:flex;flex-direction:column}
.ga-body:focus,.ga-msg:focus{outline:none}
.ga-msg-user{align-items:flex-end}
.ga-meta{display:flex;align-items:baseline;gap:6px;margin-top:4px;font-size:var(--ga-font-size-xs);line-height:1.3;color:var(--ga-muted);white-space:nowrap}
.ga-meta b{font-weight:400}
.ga-bubble{max-width:85%;background:var(--ga-user-bg);color:var(--ga-user-fg);padding:9px 14px;border-radius:var(--ga-radius-bubble);white-space:pre-wrap;overflow-wrap:anywhere}
.ga-msg-assistant .ga-content{overflow-wrap:anywhere;min-height:1.5em}
.ga-content>:first-child{margin-top:0}.ga-content>:last-child{margin-bottom:0}
.ga-content p{margin:0 0 10px}
.ga-content :is(h3,h4,h5,h6){margin:14px 0 6px;font-size:1.05em;line-height:1.35}
.ga-content :is(h5,h6){font-size:1em}
.ga-content ul,.ga-content ol{margin:0 0 10px;padding-inline-start:22px}
.ga-content li{margin:3px 0}
.ga-content a{color:var(--ga-accent-link);text-decoration:underline;text-underline-offset:2px}
.ga-content a svg{display:inline-block;width:.85em;height:.85em;margin-inline-start:2px;vertical-align:-.05em}
/* A link alone in its paragraph is the answer's action (book, apply, pay): a button in the site's link colour. */
.ga-content a.ga-link-action{display:inline-flex;align-items:center;gap:4px;max-width:100%;padding:7px 14px;border:1px solid var(--ga-accent-link);border-radius:var(--ga-radius-sm);
  background:var(--ga-bg);color:var(--ga-accent-link);font-weight:600;text-decoration:none}
.ga-content a.ga-link-action:hover{background:var(--ga-accent-link);color:var(--ga-bg)}
/* Its source numbers beside it: the button gets narrower rather than leaving them alone on the next line. */
.ga-content p.ga-action{display:flex;align-items:center;gap:4px}
.ga-content code{font:.875em/1.5 var(--ga-font-mono);background:var(--ga-code-bg);padding:1px 5px;border-radius:var(--ga-radius-sm)}
.ga-content pre{background:var(--ga-code-bg);padding:10px 12px;border-radius:var(--ga-radius-md);overflow-x:auto;margin:0 0 10px}
.ga-content pre code{background:none;padding:0;white-space:pre}
.ga-content blockquote{margin:0 0 10px;padding-inline-start:12px;border-inline-start:3px solid var(--ga-border);color:var(--ga-muted)}
.ga-content hr{border:0;border-top:1px solid var(--ga-border);margin:12px 0}
.ga-table{overflow-x:auto;max-width:100%;margin:0 0 10px}
.ga-content table{border-collapse:collapse;font-size:var(--ga-font-size-sm)}
.ga-content th,.ga-content td{border:1px solid var(--ga-border);padding:5px 8px;text-align:start;vertical-align:top}
/* Table cells wrap between words only: "Giorni" must not break as "Gior/ni"; a wide table scrolls instead. */
.ga-content :is(th,td){overflow-wrap:normal;word-break:normal;min-width:4.5em}
.ga-content th{background:var(--ga-surface-2)}
.ga-cite{display:inline-grid;place-items:center;min-width:17px;height:17px;padding:0 4px;margin:0 1px;border-radius:var(--ga-radius-sm);font-size:var(--ga-font-size-xs);font-weight:600;
  line-height:1;vertical-align:2px;background:var(--ga-surface);color:var(--ga-muted);text-decoration:none!important;border:0;cursor:pointer;font-family:inherit}
.ga-content .ga-cite{color:var(--ga-muted)}
a.ga-cite:hover,button.ga-cite:hover,.ga-content a.ga-cite:hover{background:var(--ga-accent);color:var(--ga-accent-text)}
/* Streaming caret: at the end of the last line of text, not on a line of its own. */
.ga-caret>:last-child:not(ul,ol,.ga-table)::after,.ga-caret>:is(ul,ol):last-child>li:last-child::after{content:"";display:inline-block;width:7px;height:1em;
  margin-inline-start:2px;vertical-align:-.15em;background:var(--ga-fg);opacity:.55;animation:ga-blink 1s steps(2) infinite}
@keyframes ga-blink{50%{opacity:0}}
.ga-status{display:flex;align-items:center;gap:8px;color:var(--ga-muted);font-size:var(--ga-font-size-sm)}
.ga-dots{display:inline-flex;gap:3px}
.ga-dots i{width:5px;height:5px;border-radius:50%;background:currentColor;animation:ga-bounce 1.2s infinite ease-in-out}
.ga-dots i:nth-child(2){animation-delay:.15s}.ga-dots i:nth-child(3){animation-delay:.3s}
@keyframes ga-bounce{0%,80%,100%{opacity:.3;transform:translateY(0)}40%{opacity:1;transform:translateY(-3px)}}
@media (prefers-reduced-motion:reduce){.ga-dots i,.ga-caret>*::after,.ga-caret li::after{animation:none}}

.ga-sources{margin-top:10px;display:flex;flex-direction:column;gap:6px}
.ga-sources-label{font-size:var(--ga-font-size-xs);font-weight:var(--ga-label-weight);color:var(--ga-label-color);text-transform:uppercase;letter-spacing:.04em}
.ga-source{display:flex;gap:8px;align-items:flex-start;padding:7px 10px;border:1px solid var(--ga-border);border-radius:var(--ga-radius-md);color:inherit;text-decoration:none;font-size:var(--ga-font-size-sm);background:var(--ga-bg)}
a.ga-source:hover,button.ga-source:hover{background:var(--ga-surface-2)}
button.ga-source{font:inherit;font-size:var(--ga-font-size-sm);width:100%;text-align:start;cursor:pointer}
.ga-source b{flex:none;min-width:18px;height:18px;display:grid;place-items:center;border-radius:var(--ga-radius-sm);background:var(--ga-surface);font-size:var(--ga-font-size-xs);color:var(--ga-muted)}
.ga-source span{flex:1;min-width:0;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.ga-source>svg{flex:none;margin-top:2px;color:var(--ga-faint)}
.ga-source-text{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}
.ga-source-verified{font-size:var(--ga-font-size-xs);color:var(--ga-accent-link)}
.ga-source-date{flex:none;margin-inline-start:auto;padding-inline-start:6px;font-size:var(--ga-font-size-xs);color:var(--ga-faint);white-space:nowrap}
.ga-source.ga-flash{border-color:var(--ga-accent)}

.ga-actions{display:flex;align-items:center;flex-wrap:wrap;gap:2px;margin-top:6px;margin-inline-start:-6px;color:var(--ga-faint)}
.ga-actions .ga-icon-btn{width:30px;height:30px;color:var(--ga-faint)}
/* Pressed: filled icon and a background, not only another colour. */
.ga-actions .ga-icon-btn[aria-pressed="true"]{color:var(--ga-accent-link);background:var(--ga-surface)}
.ga-actions .ga-icon-btn[aria-pressed="true"] svg{fill:currentColor}
.ga-actions.ga-actions-text{gap:6px 10px;margin-inline-start:0;margin-top:10px}
.ga-actions-text .ga-copy{margin-inline-start:auto}
.ga-rate{display:flex;align-items:center;flex-wrap:wrap;gap:6px 8px;font-size:var(--ga-font-size-sm);color:var(--ga-muted)}
.ga-rate-btn{display:inline-flex;align-items:center;gap:4px;min-width:48px;justify-content:center;font:inherit;font-weight:600;padding:3px 12px;
  border:1px solid var(--ga-accent-link);border-radius:var(--ga-radius-sm);background:var(--ga-bg);color:var(--ga-accent-link);cursor:pointer}
.ga-rate-btn:hover{background:var(--ga-surface)}
.ga-rate-btn[aria-pressed=true]{background:var(--ga-accent);border-color:var(--ga-accent);color:var(--ga-accent-text)}
.ga-rate-btn svg{display:none}
.ga-rate-btn[aria-pressed=true] svg{display:block}
.ga-note{font-size:var(--ga-font-size-xs);color:var(--ga-muted);margin-top:4px}
.ga-error{display:flex;align-items:center;gap:10px;flex-wrap:wrap;color:var(--ga-danger);font-size:var(--ga-font-size-sm);margin-top:4px}
.ga-error-alt{margin-top:12px;display:flex;flex-direction:column;gap:6px}
.ga-link-btn{font:inherit;font-size:var(--ga-font-size-sm);background:none;border:1px solid var(--ga-border);color:var(--ga-fg);border-radius:var(--ga-radius-sm);padding:3px 10px;cursor:pointer}
.ga-link-btn:hover{background:var(--ga-surface)}

/* history */
.ga-history{display:flex;flex-direction:column;gap:2px}
.ga-history-item{display:flex;align-items:center;gap:4px;border-radius:var(--ga-radius-md)}
.ga-history-item:hover{background:var(--ga-surface-2)}
.ga-history-open{flex:1;min-width:0;text-align:start;font:inherit;color:var(--ga-fg);background:none;border:0;padding:10px 12px;cursor:pointer;border-radius:var(--ga-radius-md)}
.ga-history-open span{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ga-history-open small{display:block;color:var(--ga-faint);font-size:var(--ga-font-size-xs)}
.ga-empty{color:var(--ga-muted);text-align:center;padding:32px 0}
/* sign-in screen (widgets for signed-in users only) */
.ga-signin{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;min-height:100%;padding:24px 12px;text-align:center}
.ga-signin-icon{display:grid;place-items:center;width:44px;height:44px;border-radius:50%;background:var(--ga-surface);color:var(--ga-accent-link)}
/* A text, not a control: focus moves here from code so it is read out, with no ring that looks like one. */
.ga-signin-text{margin:0;max-width:30em;overflow-wrap:anywhere}.ga-signin-text:focus{outline:none}
a.ga-signin-btn{padding:10px 22px;font-size:var(--ga-font-size);font-weight:600;text-decoration:none}
.ga-paused-head{min-height:0;padding:12px 8px 4px}
.ga-paused-under{display:flex;flex-direction:column;gap:14px;margin-top:12px}

/* error and status banner, above the composer */
.ga-banner{display:flex;align-items:flex-start;gap:6px;flex:none;margin:6px 12px 0;padding:7px 6px 7px 12px;background:var(--ga-surface);color:var(--ga-fg);
  font-size:var(--ga-font-size-sm);line-height:1.45;border-inline-start:3px solid var(--ga-danger);
  border-start-start-radius:0;border-end-start-radius:0;border-start-end-radius:var(--ga-radius-md);border-end-end-radius:var(--ga-radius-md)}
.ga-banner-text{flex:1;min-width:0;padding-top:2px;overflow-wrap:anywhere}
.ga-banner .ga-icon-btn{width:26px;height:26px}

/* while a request for a person waits (1.0.47): the minutes waited and the cancel button, above the composer */
.ga-wait{display:flex;align-items:center;flex-wrap:wrap;gap:4px 10px;flex:none;margin:6px 12px 0;padding:6px 8px 6px 12px;background:var(--ga-surface);color:var(--ga-fg);
  font-size:var(--ga-font-size-sm);line-height:1.45;border-radius:var(--ga-radius-md)}
.ga-wait-dot{flex:none;align-self:flex-start;width:8px;height:8px;margin-top:calc(.725em - 4px);border-radius:50%;background:var(--ga-accent)}
.ga-wait-body{flex:1 1 12em;min-width:0;display:flex;flex-direction:column}
.ga-wait-more{color:var(--ga-muted);font-size:var(--ga-font-size-xs)}
.ga-wait .ga-link-btn{flex:none;margin-inline-start:auto;min-height:32px}

/* composer */
.ga-footer{padding:8px 12px calc(10px + env(safe-area-inset-bottom,0px));flex:none}
.ga-composer{display:flex;align-items:flex-end;gap:6px;border:1px solid var(--ga-border);border-radius:var(--ga-radius-input);padding:6px 6px 6px 14px;background:var(--ga-bg);transition:border-color .12s}
.ga-composer:focus-within{border-color:var(--ga-composer-focus);box-shadow:0 0 0 1px var(--ga-composer-focus)}
.ga-input{flex:1;min-width:0;border:0;outline:0;resize:none;background:transparent;color:var(--ga-fg);font:inherit;line-height:1.5;max-height:150px;padding:5px 0;margin:0}
.ga-input:focus-visible{outline:none}
.ga-input::placeholder{color:var(--ga-faint);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ga-send{width:34px;height:34px;flex:none;border:0;border-radius:var(--ga-radius-control);cursor:pointer;display:grid;place-items:center;background:var(--ga-accent);color:var(--ga-accent-text);padding:0}
.ga-send:disabled,.ga-send[aria-disabled=true]{background:var(--ga-surface);color:var(--ga-faint);cursor:default}
.ga-mic{width:34px;height:34px;flex:none;border-radius:var(--ga-radius-control)}
.ga-mic-on{color:var(--ga-accent-text);background:var(--ga-accent)}
.ga-mic-on:hover{background:var(--ga-accent)}
@media (prefers-reduced-motion:no-preference){.ga-mic-on{animation:ga-pulse 1.4s ease-in-out infinite}}
.ga-attach{width:34px;height:34px;flex:none;border-radius:var(--ga-radius-control);margin-inline-start:-8px}
.ga-notes-btn{display:none;width:34px;height:34px;flex:none;border-radius:var(--ga-radius-control)}
.ga-tray{display:flex;flex-wrap:wrap;gap:8px;padding:0 2px 8px}
.ga-attach-hint{margin:0 2px 6px;font-size:var(--ga-font-size-xs);line-height:1.4;color:var(--ga-muted)}
.ga-tray-item{position:relative;width:56px;height:56px;border-radius:var(--ga-radius-md);overflow:hidden;border:1px solid var(--ga-border);background:var(--ga-surface)}
.ga-tray-item img{width:100%;height:100%;object-fit:cover;display:block}
.ga-tray-x{position:absolute;top:2px;inset-inline-end:2px;width:20px;height:20px;border-radius:50%;border:0;padding:0;display:grid;place-items:center;cursor:pointer;background:rgba(0,0,0,.6);color:#fff}
.ga-tray-x:focus-visible{outline:2px solid var(--ga-accent);outline-offset:1px}
.ga-tray-bad{border:2px solid var(--ga-danger)}
.ga-tray-error{flex-basis:100%;color:var(--ga-danger);font-size:var(--ga-font-size-xs);line-height:1.4}
.ga-tray-error p{margin:0}
.ga-count{margin:4px 4px 0;font-size:var(--ga-font-size-xs);color:var(--ga-muted);text-align:end;font-variant-numeric:tabular-nums}
.ga-images{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:6px;max-width:85%;margin-bottom:4px}
.ga-image{display:block;width:120px;height:90px;border-radius:var(--ga-radius-md);overflow:hidden;border:1px solid var(--ga-border);background:var(--ga-surface)}
.ga-image img{width:100%;height:100%;object-fit:cover;display:block}
.ga-image-missing{display:grid;place-items:center;font-size:var(--ga-font-size-xs);color:var(--ga-muted);text-align:center;padding:4px}
.ga-panel.ga-drop .ga-composer{border-color:var(--ga-accent);box-shadow:0 0 0 3px color-mix(in srgb,var(--ga-accent) 25%,transparent)}
@keyframes ga-pulse{50%{box-shadow:0 0 0 6px color-mix(in srgb,var(--ga-accent) 25%,transparent)}}
.ga-memory{border-top:1px solid var(--ga-border);margin-top:16px;padding-top:12px}
.ga-memory h3{font-size:14px;margin:0 0 4px}
.ga-memory-hint{color:var(--ga-muted);font-size:var(--ga-font-size-xs);margin:0 0 8px}
.ga-memory-list{list-style:none;margin:0 0 8px;padding:0}
.ga-memory-item{display:flex;align-items:center;gap:6px;justify-content:space-between;padding:4px 0 4px 2px;font-size:var(--ga-font-size-sm);border-radius:var(--ga-radius-sm)}
.ga-memory-item:hover{background:var(--ga-surface-2)}
.ga-memory .ga-empty{padding:4px 0 8px;text-align:start}
.ga-disclaimer{margin:7px 4px 0;font-size:var(--ga-font-size-sm);line-height:1.4;color:var(--ga-faint);text-align:var(--ga-disclaimer-align)}
.ga-disclaimer a,.ga-ack-text a{color:var(--ga-accent-link);text-decoration:underline;text-underline-offset:2px}
.ga-disclaimer a{white-space:nowrap}
.ga-disclaimer a svg,.ga-ack-text a svg{display:inline-block;width:.9em;height:.9em;margin-inline-start:2px;vertical-align:-.1em}
.ga-ack{display:flex;align-items:center;gap:10px 12px;flex-wrap:wrap;margin:0 0 8px;padding:10px 12px;border:1px solid var(--ga-border);border-radius:var(--ga-radius-sm);background:var(--ga-surface-2)}
/* A long text scrolls on its own, so the button stays in the panel on small screens; the padding keeps the focus ring of its links whole. */
.ga-ack-text{flex:1 1 12em;margin:-4px;padding:4px;font-size:var(--ga-font-size-sm);line-height:1.45;overflow-wrap:anywhere;max-height:25vh;overflow:auto}
.ga-ack-btn{flex:none;min-height:36px;font-weight:600}
/* tools, approvals, handoff, follow-ups */
.ga-tools{display:flex;flex-wrap:wrap;gap:6px;margin:0 0 8px}
.ga-tool{display:inline-flex;align-items:center;gap:6px;font-size:var(--ga-font-size-xs);color:var(--ga-muted);background:var(--ga-surface-2);border:1px solid var(--ga-border);border-radius:var(--ga-radius-pill);padding:3px 10px 3px 8px}
.ga-tool svg{flex:none}
.ga-tool-error{color:var(--ga-danger)}
.ga-spin{width:12px;height:12px;border-radius:50%;border:2px solid currentColor;border-right-color:transparent;animation:ga-rot .8s linear infinite;flex:none}
@keyframes ga-rot{to{transform:rotate(360deg)}}
@media (prefers-reduced-motion:reduce){.ga-spin{animation:none}}
.ga-confirm{border:1px solid var(--ga-border);border-radius:var(--ga-radius-md);padding:12px 14px;margin:4px 0 8px;background:var(--ga-surface-2)}
.ga-confirm p{margin:0 0 4px;font-size:var(--ga-font-size-xs);color:var(--ga-muted)}
.ga-confirm b{display:block;margin-bottom:6px}
.ga-confirm dl{margin:0 0 10px;display:grid;grid-template-columns:auto 1fr;gap:2px 10px;font-size:var(--ga-font-size-sm)}
.ga-confirm dt{color:var(--ga-muted)}
.ga-confirm dd{margin:0;overflow-wrap:anywhere}
.ga-confirm-row{display:flex;gap:8px}
.ga-btn{font:inherit;font-size:var(--ga-font-size-sm);border-radius:var(--ga-radius-sm);padding:6px 14px;cursor:pointer;border:1px solid var(--ga-border);background:var(--ga-bg);color:var(--ga-fg)}
.ga-btn:hover{background:var(--ga-surface)}
.ga-btn-primary{background:var(--ga-accent);color:var(--ga-accent-text);border-color:transparent}
.ga-btn-primary:hover{background:var(--ga-accent);filter:brightness(.95)}
.ga-btn:disabled,.ga-btn[aria-disabled=true]{opacity:.5;cursor:default}
.ga-handoff{display:flex;flex-direction:column;align-items:flex-start;gap:8px;border-inline-start:3px solid var(--ga-accent);background:var(--ga-surface-2);padding:10px 12px;border-start-start-radius:0;border-end-start-radius:0;border-start-end-radius:var(--ga-radius-md);border-end-end-radius:var(--ga-radius-md);margin:6px 0;font-size:var(--ga-font-size-sm)}
/* The team's message keeps its own lines; a line in the visitor's language before it is small and grey, as notices are. */
.ga-handoff>span{white-space:pre-line}
.ga-handoff>.ga-handoff-lead{color:var(--ga-muted);font-size:var(--ga-font-size-xs);margin-bottom:-4px}
.ga-handoff a{max-width:100%;color:var(--ga-accent-link);overflow-wrap:anywhere}
.ga-handoff a svg{display:inline-block;width:.9em;height:.9em;margin-inline-start:3px;vertical-align:-.1em}
.ga-system{text-align:center;color:var(--ga-muted);font-size:var(--ga-font-size-xs);margin:4px 0}
/* The visitor's answer to an offer under the assistant's words: a row of its own, spaced as a notice between messages. */
.ga-msg>.ga-system:not(:first-child){margin-top:22px}
/* an offer of a person (1.0.47): the question, what happens, Yes and No */
.ga-propose{display:flex;align-items:flex-start;gap:10px;border:1px solid var(--ga-border);border-radius:var(--ga-radius-md);padding:12px 14px;margin:6px 0;background:var(--ga-surface-2)}
.ga-propose:focus-visible{outline:2px solid var(--ga-focus);outline-offset:2px}
.ga-propose-icon{flex:none;display:grid;place-items:center;width:28px;height:28px;border-radius:50%;background:var(--ga-bg);color:var(--ga-accent-link)}
.ga-propose-icon svg{width:16px;height:16px}
.ga-propose-body{flex:1;min-width:0}
.ga-propose p{margin:0;overflow-wrap:anywhere}
.ga-propose-q{font-weight:600}
.ga-propose .ga-propose-line{margin-top:2px;font-size:var(--ga-font-size-sm);color:var(--ga-muted)}
/* the answers one under the other, as wide as the card: easy to tap, and long labels in any language fit */
.ga-propose .ga-confirm-row{flex-direction:column;margin-top:10px}
.ga-propose .ga-btn{min-height:40px}
.ga-busy .ga-links{align-self:stretch;margin-top:2px}
.ga-author-dot{flex:none;align-self:center;width:8px;height:8px;border-radius:50%;background:var(--ga-accent)}
.ga-followups{display:flex;flex-direction:column;gap:6px;margin-top:10px}
.ga-followups-label{font-size:var(--ga-font-size-xs);font-weight:var(--ga-label-weight);color:var(--ga-label-color);text-transform:uppercase;letter-spacing:.04em}
.ga-followup{align-self:flex-start;max-width:100%;text-align:start;font:inherit;font-size:var(--ga-font-size-sm);color:var(--ga-fg);background:var(--ga-bg);border:1px solid var(--ga-border);border-radius:var(--ga-radius-md);padding:6px 12px;cursor:pointer}
.ga-followup:hover{background:var(--ga-surface-2);border-color:var(--ga-faint)}
/* help center tabs (Home, Messages, Help) */
.ga-tabs{display:flex;flex:none;border-top:1px solid var(--ga-border);padding:4px 8px calc(4px + env(safe-area-inset-bottom,0px));background:var(--ga-bg)}
.ga-tab{position:relative;flex:1;display:flex;flex-direction:column;align-items:center;gap:2px;padding:7px 4px 5px;border:0;background:none;border-radius:var(--ga-radius-md);cursor:pointer;
  color:var(--ga-muted);font:inherit;font-size:var(--ga-font-size-xs);font-weight:500;line-height:1.2}
@media (hover:hover){.ga-tab:hover{background:var(--ga-surface-2);color:var(--ga-fg)}}
/* Current tab: a bar and bold text, not only the colour. */
.ga-tab[aria-current=page]{color:var(--ga-accent-link);font-weight:650}
.ga-tab[aria-current=page]::before{content:"";position:absolute;top:-4px;inset-inline:22%;height:3px;background:currentColor;border-radius:0 0 2px 2px}
.ga-ask{display:flex;align-items:center;gap:12px;width:100%;text-align:start;font:inherit;color:var(--ga-fg);background:var(--ga-bg);
  border:1px solid var(--ga-border);border-radius:var(--ga-radius-md);padding:12px 12px 12px 16px;cursor:pointer;box-shadow:0 1px 2px rgba(16,24,40,.05)}
.ga-ask:hover{border-color:var(--ga-faint);background:var(--ga-surface-2)}
.ga-ask-text{flex:1;min-width:0;display:flex;flex-direction:column;gap:1px}
.ga-ask-text b{font-weight:600}
.ga-ask-text span{color:var(--ga-muted);font-size:var(--ga-font-size-sm);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ga-ask-go{flex:none;width:32px;height:32px;border-radius:var(--ga-radius-control);display:grid;place-items:center;background:var(--ga-accent);color:var(--ga-accent-text)}
.ga-search{display:flex;align-items:center;gap:8px;height:42px;padding:0 12px;border:1px solid var(--ga-border);border-radius:var(--ga-radius-md);background:var(--ga-surface-2);color:var(--ga-faint)}
.ga-search:focus-within{border-color:var(--ga-faint);background:var(--ga-bg)}
.ga-search svg{flex:none}
.ga-search-input{flex:1;min-width:0;border:0;outline:0;background:transparent;color:var(--ga-fg);font:inherit;padding:0;margin:0;height:100%}
.ga-search-input::placeholder{color:var(--ga-faint)}
.ga-search-input:focus-visible{outline:none}
/* Phones zoom into fields under 16px: at least 16px on touch and small screens. After the rules above, which reset the font. */
@media (pointer:coarse),(max-width:640px){.ga-input,.ga-search-input{font-size:max(16px,1em)}}
.ga-help{display:flex;flex-direction:column;gap:10px}
.ga-help-list{display:flex;flex-direction:column}
.ga-help-row{display:flex;align-items:center;gap:10px;width:100%;text-align:start;font:inherit;color:var(--ga-fg);background:none;border:0;
  border-bottom:1px solid var(--ga-border);padding:12px 6px;cursor:pointer}
.ga-help-row:last-child{border-bottom:0}
.ga-help-row:hover{background:var(--ga-surface-2)}
.ga-help-row svg{flex:none;color:var(--ga-faint)}
.ga-panel[dir=rtl] .ga-help-row svg,.ga-panel[dir=rtl] [data-role=back] svg{transform:scaleX(-1)}
.ga-panel[dir=rtl] :is(p,h1,h2,h3,h4,li,b,span,small,input,textarea){unicode-bidi:plaintext}
.ga-help-row-text{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}
.ga-help-row-text b{font-weight:600}
.ga-help-row-text span{color:var(--ga-muted);font-size:var(--ga-font-size-sm);line-height:1.4}
.ga-help-snippet{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.ga-more{align-self:center;margin-top:10px}
.ga-loading{justify-content:center;padding:28px 0}
.ga-article{padding:4px 4px 12px}
.ga-article h2{margin:0 0 4px;font-size:20px;line-height:1.3;font-weight:650;letter-spacing:-.01em}
.ga-article h2:focus{outline:none}
.ga-article-date{color:var(--ga-faint);font-size:var(--ga-font-size-xs);margin-bottom:12px}
.ga-article .ga-content{margin-top:10px}
.ga-article .ga-link-card{margin-top:16px}
.ga-article-ask{margin-top:20px;padding-top:16px;border-top:1px solid var(--ga-border);display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;color:var(--ga-muted)}
.ga-history-new{width:100%;margin-bottom:10px;padding:9px 14px}
/* files in the tray and on messages */
.ga-tray-item.ga-tray-file{width:auto;max-width:240px;display:flex;align-items:center;padding:0 32px 0 8px;background:var(--ga-bg)}
.ga-file{display:flex;max-width:260px;text-align:start;font:inherit;color:var(--ga-fg);background:var(--ga-bg);border:1px solid var(--ga-border);border-radius:var(--ga-radius-md);padding:8px 12px 8px 8px;cursor:pointer}
.ga-file:hover{background:var(--ga-surface-2)}
.ga-file-label{display:flex;align-items:center;gap:10px;min-width:0}
.ga-file-icon{flex:none;width:34px;height:34px;border-radius:var(--ga-radius-sm);display:grid;place-items:center;background:var(--ga-accent);color:var(--ga-accent-text)}
.ga-file-icon svg{width:18px;height:18px}
.ga-file-text{min-width:0;display:flex;flex-direction:column;line-height:1.3}
.ga-file-text b{font-size:var(--ga-font-size-sm);font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ga-file-text small{font-size:var(--ga-font-size-xs);color:var(--ga-faint)}
/* Structural variants: host attributes set by presets (presets.ts) or theme settings. */
:host([data-ga-header=solid]){--ga-header-bg:var(--ga-accent);--ga-header-fg:var(--ga-accent-text);--ga-header-border:transparent;
  --ga-header-button:var(--ga-accent-text);--ga-header-button-hover:color-mix(in srgb,var(--ga-accent-text) 16%,transparent)}
:host([data-ga-header=solid]) .ga-header{min-height:64px}
:host([data-ga-header=solid]) .ga-title-sub{color:inherit}
/* On the brand colour the focus ring takes the header's text colour, which contrasts with it by design. */
:host([data-ga-header=solid]) :is(.ga-header,.ga-menu-wrap)>button:focus-visible{outline-color:var(--ga-header-fg)}
:host([data-ga-header=solid]) .ga-avatar{width:36px;height:36px;border-radius:var(--ga-avatar-radius);background:transparent;color:inherit;box-shadow:inset 0 0 0 2px currentColor}
:host([data-ga-suggestions=list]) :is(.ga-suggestions,.ga-followups,.ga-links){gap:0}
:host([data-ga-suggestions=list]) :is(.ga-suggestion,.ga-followup){align-self:stretch;border:0;border-bottom:1px solid var(--ga-border);
  border-radius:0;background:transparent;padding:12px 4px;color:var(--ga-accent-link);font-weight:600}
:host([data-ga-suggestions=list]) :is(.ga-suggestion,.ga-followup):hover{background:transparent;text-decoration:underline}
:host([data-ga-suggestions=list]) .ga-suggestion svg{color:var(--ga-accent-link)}
/* Link cards become rows aligned with the suggestion rows. */
:host([data-ga-suggestions=list]) .ga-links .ga-link-card{gap:10px;border:0;border-bottom:1px solid var(--ga-border);border-radius:0;background:transparent;padding:12px 4px;color:var(--ga-accent-link)}
:host([data-ga-suggestions=list]) .ga-links .ga-link-card:hover{background:transparent}
:host([data-ga-suggestions=list]) .ga-links .ga-link-card:hover b{text-decoration:underline}
:host([data-ga-messages=boxed]) .ga-msg-assistant .ga-content{background:var(--ga-surface);border-inline-start:4px solid var(--ga-accent-link);
  padding:10px 14px;border-radius:var(--ga-radius-sm)}
/* Very short viewports (400% zoom, landscape phones): compact header, notes behind a button. */
@media (max-height:480px){
  .ga-header,:host([data-ga-header=solid]) .ga-header{min-height:44px;padding-block:3px}
  .ga-avatar{display:none}
  .ga-body{padding-top:10px}
  .ga-footer{padding-top:6px}
  .ga-notes-btn{display:grid}
  .ga-disclaimer:not(.ga-notes-open){display:none}
}
/* Windows high-contrast and other forced-colour modes: keep shapes and focus visible. */
@media (forced-colors: active){.ga-panel,.ga-composer,.ga-suggestion,.ga-followup,.ga-notice,.ga-link-card,.ga-ask,.ga-search,.ga-file,.ga-menu,.ga-msg-user .ga-bubble,.ga-signin-btn,.ga-ack{border:1px solid CanvasText}
  .ga-tab[aria-current=page],.ga-actions [aria-pressed=true],.ga-rate-btn[aria-pressed=true]{outline:2px solid Highlight;outline-offset:1px}
  .ga-tab[aria-current=page]::before{background:Highlight}
  .ga-send{border:1px solid ButtonText;forced-color-adjust:none;background:ButtonText;color:ButtonFace}.ga-composer:focus-within{outline:2px solid Highlight}}
`;

/** The launcher badge for replies from a person, written before the panel (and its styles) exist. */
export const UNREAD_STYLES = /* css */ `
.ga-badge{position:absolute;top:-4px;inset-inline-end:-4px;min-width:20px;height:20px;padding:0 5px;box-sizing:border-box;border-radius:10px;
background:#b42318;color:#fff;font:700 12px/20px system-ui,sans-serif;text-align:center;box-shadow:0 0 0 2px var(--ga-bg,#fff);pointer-events:none}
.ga-unread-sr{position:absolute;width:1px;height:1px;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
@media (forced-colors:active){.ga-badge{border:1px solid CanvasText}}
`;
