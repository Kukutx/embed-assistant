/**
 * All widget CSS lives in the Shadow DOM, so host page styles cannot leak in or out.
 *
 * Theming: every visual decision is a design token (a CSS custom property) with its default on :host.
 * Presets (presets.ts) and saved theme settings replace tokens through a separate :host rule; host pages can
 * override any token with `[data-embed-assistant]{--ea-…:…}`, which wins because outer rules beat :host.
 * Structural variants are host attributes: data-ea-header (plain|solid), data-ea-suggestions (cards|list),
 * data-ea-messages (bubble|boxed), data-ea-feedback (icons|text), data-ea-meta (none|name-time),
 * data-ea-sections, data-ea-scheme (light|dark). Docs: docs/theming.md.
 */
import { DEFAULT_Z_INDEX_OPEN, SYSTEM_FONT } from "./presets.js";

export const STYLES = /* css */ `
:host{all:initial;
  /* colour */
  --ea-accent:#2563eb;--ea-accent-text:#fff;--ea-accent-link:#1d4ed8;--ea-focus:var(--ea-accent-link);
  --ea-bg:#ffffff;--ea-fg:#16181d;--ea-muted:#5f6672;--ea-faint:#6b7280;--ea-border:#e4e6ea;--ea-surface:#f3f4f6;
  --ea-surface-2:#f8f9fa;--ea-code-bg:#f3f4f6;--ea-danger:#b42318;--ea-scroll:rgba(16,24,40,.22);--ea-scroll-hover:rgba(16,24,40,.38);
  --ea-shadow:0 12px 48px rgba(16,24,40,.18),0 2px 8px rgba(16,24,40,.08);
  /* type */
  --ea-font:${SYSTEM_FONT};
  --ea-font-mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;--ea-font-size:14.5px;--ea-line-height:1.55;
  --ea-font-size-sm:calc(var(--ea-font-size) * .875);--ea-font-size-xs:calc(var(--ea-font-size) * .8);
  --ea-title-size:15px;--ea-title-weight:600;--ea-heading-size:22px;--ea-heading-weight:650;--ea-heading-color:inherit;
  /* shape: every radius derives from --ea-radius, so radius 0 squares the whole widget */
  --ea-radius:16px;--ea-radius-sm:min(8px,var(--ea-radius));--ea-radius-md:min(12px,var(--ea-radius));
  --ea-radius-bubble:min(18px,var(--ea-radius));--ea-radius-input:min(22px,calc(var(--ea-radius) * 1.4));
  --ea-radius-control:50%;--ea-radius-pill:999px;--ea-avatar-radius:50%;--ea-composer-focus:var(--ea-focus);
  /* layout */
  --ea-width:400px;--ea-max-height:680px;--ea-offset-x:20px;--ea-offset-y:20px;--ea-launcher-size:56px;--ea-gap:12px;--ea-z-index:2147483000;--ea-z-index-open:${DEFAULT_Z_INDEX_OPEN};
  --ea-panel-bottom:calc(var(--ea-offset-y) + var(--ea-launcher-size) + var(--ea-gap));
  /* components */
  --ea-header-bg:transparent;--ea-header-fg:inherit;--ea-header-border:var(--ea-border);--ea-header-button:var(--ea-muted);
  --ea-header-button-hover:var(--ea-surface);--ea-label-color:var(--ea-muted);--ea-label-weight:600;--ea-disclaimer-align:center;--ea-user-bg:var(--ea-surface);--ea-user-fg:inherit;
  --ea-launcher-bg:var(--ea-accent);--ea-launcher-fg:var(--ea-accent-text);--ea-launcher-radius:50%;--ea-launcher-pill-radius:26px;--ea-launcher-border:none;
  --ea-launcher-shadow:0 6px 24px rgba(0,0,0,.18),0 2px 6px rgba(0,0,0,.12)}
:host([data-ea-scheme=dark]){--ea-bg:#17181b;--ea-fg:#ececee;--ea-muted:#a4a8b1;--ea-faint:#8e939c;--ea-border:#2c2e33;--ea-surface:#25272c;
  --ea-surface-2:#1e2024;--ea-code-bg:#222429;--ea-shadow:0 12px 48px rgba(0,0,0,.5);--ea-danger:#f97066;
  --ea-scroll:rgba(255,255,255,.2);--ea-scroll-hover:rgba(255,255,255,.34)}
*,*::before,*::after{box-sizing:border-box}
/* The open panel stacks above the button: over accessibility and cookie widgets, which may cover the button. */
.ea-panel{color-scheme:light;z-index:var(--ea-z-index-open);
  position:fixed;bottom:var(--ea-panel-bottom);right:var(--ea-offset-x);width:var(--ea-width);
  height:min(var(--ea-max-height),calc(100vh - var(--ea-panel-bottom) - var(--ea-offset-y)));
  height:min(var(--ea-max-height),calc(100dvh - var(--ea-panel-bottom) - var(--ea-offset-y)));
  display:flex;flex-direction:column;background:var(--ea-bg);color:var(--ea-fg);border:1px solid var(--ea-border);
  border-radius:var(--ea-radius);box-shadow:var(--ea-shadow);overflow:hidden;
  font:var(--ea-font-size)/var(--ea-line-height) var(--ea-font);
  -webkit-font-smoothing:antialiased;text-align:start;opacity:0;transform:translateY(12px) scale(.98);
  transform-origin:bottom right;transition:opacity .16s ease,transform .16s ease,width .2s ease,height .2s ease;pointer-events:none;visibility:hidden}
.ea-panel.ea-left{right:auto;left:var(--ea-offset-x);transform-origin:bottom left}
.ea-panel.ea-open{opacity:1;transform:none;pointer-events:auto;visibility:visible}
.ea-panel.ea-expanded{width:min(760px,calc(100vw - 2 * var(--ea-offset-x)));
  height:calc(100vh - var(--ea-panel-bottom) - var(--ea-offset-y));height:calc(100dvh - var(--ea-panel-bottom) - var(--ea-offset-y))}
.ea-panel.ea-dark{color-scheme:dark}
/* Scrollbars: thin, theme-coloured, no arrow buttons (the system default is a light bar with arrows, also in dark mode). */
.ea-panel ::-webkit-scrollbar{width:10px;height:10px}
.ea-panel ::-webkit-scrollbar-track,.ea-panel ::-webkit-scrollbar-corner{background:transparent}
.ea-panel ::-webkit-scrollbar-button{display:none;width:0;height:0}
.ea-panel ::-webkit-scrollbar-thumb{background:var(--ea-scroll);border-radius:var(--ea-radius-md);border:3px solid transparent;background-clip:padding-box}
.ea-panel ::-webkit-scrollbar-thumb:hover{background:var(--ea-scroll-hover);background-clip:padding-box}
@supports not selector(::-webkit-scrollbar){.ea-panel *{scrollbar-width:thin;scrollbar-color:var(--ea-scroll) transparent}}
/* Full screen on phones and on short viewports (landscape phones, 200% zoom). Keep in sync with FULLSCREEN in app.ts. */
@media (max-width:640px),(max-height:500px){
  .ea-panel,.ea-panel.ea-expanded{inset:0;width:100%;height:100%;border-radius:0;border:0;transform:translateY(16px)}
  .ea-panel.ea-open{transform:none}
  .ea-expand{display:none!important}
}
/* inline mode: fills the host element, sits in the page flow */
.ea-panel.ea-inline,.ea-panel.ea-inline.ea-open{position:relative;inset:auto;z-index:var(--ea-z-index);width:100%;height:100%;min-height:360px;
  border-radius:var(--ea-radius);border:1px solid var(--ea-border);box-shadow:none;transform:none;transition:none}
@media (prefers-reduced-motion:reduce){.ea-panel{transition:none}}
.ea-panel [hidden]{display:none!important}
.ea-sr{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}

/* header */
.ea-header{position:relative;display:flex;align-items:center;gap:6px;padding-block:10px;padding-inline:16px 10px;border-bottom:1px solid var(--ea-header-border);min-height:54px;flex:none;background:var(--ea-header-bg);color:var(--ea-header-fg)}
.ea-title{flex:1;min-width:0;display:flex;align-items:center;gap:10px}
.ea-title-text{flex:1;min-width:0;display:flex;flex-direction:column;gap:1px}
.ea-title h2{margin:0;font:inherit;font-weight:var(--ea-title-weight);font-size:var(--ea-title-size);line-height:1.25;letter-spacing:normal;
  overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow-wrap:anywhere}
/* Under the name, in one quiet style: the subtitle (cut if long). */
.ea-title-sub{display:flex;gap:6px;font-size:var(--ea-font-size-xs);line-height:1.3;color:var(--ea-muted)}
/* "Name · IA · 11:39" under answers: plain text, no box. */
.ea-meta b+.ea-ai>[title]::before{content:"·";margin-inline-end:6px}
.ea-ai>[title]{cursor:help}
/* A long subtitle or name in a meta line is cut, never wrapped. */
.ea-subtitle,.ea-meta b{margin:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ea-avatar{width:30px;height:30px;border-radius:var(--ea-radius-sm);background:var(--ea-accent);color:var(--ea-accent-text);display:grid;place-items:center;flex:none;overflow:hidden}
.ea-avatar.ea-avatar-img{background:transparent;border-radius:var(--ea-radius-sm)}
.ea-look-icon{display:grid;place-items:center}
.ea-look-img{display:block;object-fit:contain}
.ea-icon-btn{width:34px;height:34px;border:0;background:transparent;color:var(--ea-muted);border-radius:var(--ea-radius-sm);display:grid;place-items:center;cursor:pointer;padding:0;flex:none}
.ea-icon-btn:hover{background:var(--ea-surface);color:var(--ea-fg)}
.ea-icon-btn[aria-disabled=true]{opacity:.6;cursor:default}
.ea-icon-btn[aria-disabled=true]:hover{background:transparent}
.ea-header .ea-icon-btn{color:var(--ea-header-button)}
.ea-header .ea-icon-btn:hover,.ea-header .ea-icon-btn[aria-expanded=true]{background:var(--ea-header-button-hover);color:var(--ea-header-fg)}
.ea-icon-btn[hidden]{display:none}
button:focus-visible,a:focus-visible,textarea:focus-visible,[tabindex="0"]:focus-visible{outline:2px solid var(--ea-focus);outline-offset:2px}
/* "More" menu in the header (new conversation, history) */
.ea-menu-wrap{position:relative;flex:none;display:flex}
.ea-menu{position:absolute;top:calc(100% + 6px);inset-inline-end:0;z-index:3;min-width:210px;max-width:min(300px,calc(100vw - 24px));padding:4px;
  background:var(--ea-bg);color:var(--ea-fg);border:1px solid var(--ea-border);border-radius:var(--ea-radius-sm);box-shadow:0 8px 28px rgba(16,24,40,.18)}
.ea-menu-item{display:flex;align-items:center;gap:10px;width:100%;padding:9px 10px;border:0;background:none;color:inherit;font:inherit;text-align:start;
  border-radius:max(0px,calc(var(--ea-radius-sm) - 2px));cursor:pointer}
.ea-menu-item:hover,.ea-menu-item:focus{background:var(--ea-surface)}
.ea-menu-item:focus-visible{outline-offset:-2px}
.ea-menu-item svg{flex:none;color:var(--ea-muted)}
/* The language choices: a heading like the other small labels, a check on the one in use */
.ea-menu-item:not([hidden])~.ea-menu-group{margin-top:4px;padding-top:4px;border-top:1px solid var(--ea-border)}
.ea-menu-label{padding:6px 10px 2px;font-size:var(--ea-font-size-xs);line-height:1.4;font-weight:var(--ea-label-weight);color:var(--ea-label-color);text-transform:uppercase;letter-spacing:.04em}
.ea-menu-item[role=menuitemradio] svg{visibility:hidden}
.ea-menu-item[aria-checked=true] svg{visibility:visible;color:inherit}

/* body */
.ea-body{flex:1;min-height:0;overflow-y:auto;overscroll-behavior:contain;scroll-behavior:smooth;padding:16px 16px 8px}
@media (prefers-reduced-motion:reduce){.ea-body{scroll-behavior:auto}}
.ea-welcome{display:flex;flex-direction:column;gap:14px;padding:14px 4px 8px}
.ea-welcome h2{margin:0 0 2px;font-size:var(--ea-heading-size);line-height:1.3;font-weight:var(--ea-heading-weight);letter-spacing:-.015em;color:var(--ea-heading-color);text-wrap:balance}
.ea-welcome h2.ea-long{font-size:calc(var(--ea-heading-size) * .8)}
.ea-intro{margin:-8px 0 0;color:var(--ea-muted)}
.ea-section{display:flex;flex-direction:column;gap:6px}
.ea-section-title{margin:4px 0 0;font-size:var(--ea-font-size-xs);line-height:1.4;font-weight:var(--ea-label-weight);color:var(--ea-label-color);text-transform:uppercase;letter-spacing:.04em}
.ea-section .ea-suggestions{margin-top:0}
.ea-notice{display:flex;align-items:flex-start;gap:10px;padding:12px 14px;border:1px solid var(--ea-border);border-radius:var(--ea-radius-md);
  background:var(--ea-surface-2);color:var(--ea-fg);text-decoration:none;font-size:var(--ea-font-size-sm);line-height:1.45}
.ea-notice>svg:first-child{flex:none;color:var(--ea-accent-link);margin-top:1px}
.ea-notice>svg:last-child:not(:first-child){flex:none;color:var(--ea-faint);margin-inline-start:auto;margin-top:2px}
a.ea-notice:hover{border-color:var(--ea-faint)}
.ea-notice-text{flex:1;min-width:0;overflow-wrap:anywhere}
.ea-links{display:flex;flex-direction:column;gap:8px}
.ea-link-card{display:flex;align-items:center;gap:12px;padding:12px 14px;border:1px solid var(--ea-border);border-radius:var(--ea-radius-md);color:var(--ea-fg);text-decoration:none;background:var(--ea-bg)}
.ea-link-card:hover{background:var(--ea-surface-2);border-color:var(--ea-faint)}
.ea-link-card svg{flex:none;color:var(--ea-accent-link)}
.ea-link-text{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px;overflow-wrap:anywhere}
.ea-link-text b{font-weight:600}
.ea-link-text span{color:var(--ea-muted);font-size:var(--ea-font-size-sm);line-height:1.4}
.ea-suggestions{display:flex;flex-direction:column;gap:8px;margin-top:4px}
.ea-suggestion{text-align:start;font:inherit;color:var(--ea-fg);background:var(--ea-bg);border:1px solid var(--ea-border);border-radius:var(--ea-radius-md);padding:10px 14px;cursor:pointer;display:flex;align-items:center;justify-content:space-between;gap:8px}
.ea-suggestion:hover{background:var(--ea-surface-2);border-color:var(--ea-faint)}
.ea-suggestion svg{flex:none;color:var(--ea-faint)}
.ea-panel[dir=rtl] :is(.ea-suggestion,.ea-link-card,.ea-notice,.ea-source,.ea-help-row,.ea-menu-item,.ea-content a) svg.ea-dir{transform:scaleX(-1)}

.ea-msg{margin:0 0 18px;display:flex;flex-direction:column}
.ea-msg-user{align-items:flex-end}
.ea-meta{display:flex;align-items:baseline;gap:6px;margin-top:4px;font-size:var(--ea-font-size-xs);line-height:1.3;color:var(--ea-muted);white-space:nowrap}
.ea-meta b{font-weight:400}
.ea-bubble{max-width:85%;background:var(--ea-user-bg);color:var(--ea-user-fg);padding:9px 14px;border-radius:var(--ea-radius-bubble);white-space:pre-wrap;overflow-wrap:anywhere}
.ea-msg-assistant .ea-content{overflow-wrap:anywhere;min-height:1.5em}
.ea-content>:first-child{margin-top:0}.ea-content>:last-child{margin-bottom:0}
.ea-content p{margin:0 0 10px}
.ea-content :is(h3,h4,h5,h6){margin:14px 0 6px;font-size:1.05em;line-height:1.35}
.ea-content :is(h5,h6){font-size:1em}
.ea-content ul,.ea-content ol{margin:0 0 10px;padding-inline-start:22px}
.ea-content li{margin:3px 0}
.ea-content a{color:var(--ea-accent-link);text-decoration:underline;text-underline-offset:2px}
.ea-content a svg{display:inline-block;width:.85em;height:.85em;margin-inline-start:2px;vertical-align:-.05em}
/* A link alone in its paragraph is the answer's action (book, apply, pay): a button in the site's link colour. */
.ea-content a.ea-link-action{display:inline-flex;align-items:center;gap:4px;max-width:100%;padding:7px 14px;border:1px solid var(--ea-accent-link);border-radius:var(--ea-radius-sm);
  background:var(--ea-bg);color:var(--ea-accent-link);font-weight:600;text-decoration:none}
.ea-content a.ea-link-action:hover{background:var(--ea-accent-link);color:var(--ea-bg)}
/* Its source numbers beside it: the button gets narrower rather than leaving them alone on the next line. */
.ea-content p.ea-action{display:flex;align-items:center;gap:4px}
.ea-content code{font:.875em/1.5 var(--ea-font-mono);background:var(--ea-code-bg);padding:1px 5px;border-radius:var(--ea-radius-sm)}
.ea-content pre{background:var(--ea-code-bg);padding:10px 12px;border-radius:var(--ea-radius-md);overflow-x:auto;margin:0 0 10px}
.ea-content pre code{background:none;padding:0;white-space:pre}
.ea-content blockquote{margin:0 0 10px;padding-inline-start:12px;border-inline-start:3px solid var(--ea-border);color:var(--ea-muted)}
.ea-content hr{border:0;border-top:1px solid var(--ea-border);margin:12px 0}
.ea-table{overflow-x:auto;max-width:100%;margin:0 0 10px}
.ea-content table{border-collapse:collapse;font-size:var(--ea-font-size-sm)}
.ea-content th,.ea-content td{border:1px solid var(--ea-border);padding:5px 8px;text-align:start;vertical-align:top}
/* Table cells wrap between words only: "Giorni" must not break as "Gior/ni"; a wide table scrolls instead. */
.ea-content :is(th,td){overflow-wrap:normal;word-break:normal;min-width:4.5em}
.ea-content th{background:var(--ea-surface-2)}
.ea-cite{display:inline-grid;place-items:center;min-width:17px;height:17px;padding:0 4px;margin:0 1px;border-radius:var(--ea-radius-sm);font-size:var(--ea-font-size-xs);font-weight:600;
  line-height:1;vertical-align:2px;background:var(--ea-surface);color:var(--ea-muted);text-decoration:none!important;border:0;cursor:pointer;font-family:inherit}
.ea-content .ea-cite{color:var(--ea-muted)}
a.ea-cite:hover,button.ea-cite:hover,.ea-content a.ea-cite:hover{background:var(--ea-accent);color:var(--ea-accent-text)}
/* Streaming caret: at the end of the last line of text, not on a line of its own. */
.ea-caret>:last-child:not(ul,ol,.ea-table)::after,.ea-caret>:is(ul,ol):last-child>li:last-child::after{content:"";display:inline-block;width:7px;height:1em;
  margin-inline-start:2px;vertical-align:-.15em;background:var(--ea-fg);opacity:.55;animation:ea-blink 1s steps(2) infinite}
@keyframes ea-blink{50%{opacity:0}}
.ea-status{display:flex;align-items:center;gap:8px;color:var(--ea-muted);font-size:var(--ea-font-size-sm)}
.ea-dots{display:inline-flex;gap:3px}
.ea-dots i{width:5px;height:5px;border-radius:50%;background:currentColor;animation:ea-bounce 1.2s infinite ease-in-out}
.ea-dots i:nth-child(2){animation-delay:.15s}.ea-dots i:nth-child(3){animation-delay:.3s}
@keyframes ea-bounce{0%,80%,100%{opacity:.3;transform:translateY(0)}40%{opacity:1;transform:translateY(-3px)}}
@media (prefers-reduced-motion:reduce){.ea-dots i,.ea-caret>*::after,.ea-caret li::after{animation:none}}

.ea-sources{margin-top:10px;display:flex;flex-direction:column;gap:6px}
.ea-sources-label{font-size:var(--ea-font-size-xs);font-weight:var(--ea-label-weight);color:var(--ea-label-color);text-transform:uppercase;letter-spacing:.04em}
.ea-source{display:flex;gap:8px;align-items:flex-start;padding:7px 10px;border:1px solid var(--ea-border);border-radius:var(--ea-radius-md);color:inherit;text-decoration:none;font-size:var(--ea-font-size-sm);background:var(--ea-bg)}
a.ea-source:hover,button.ea-source:hover{background:var(--ea-surface-2)}
button.ea-source{font:inherit;font-size:var(--ea-font-size-sm);width:100%;text-align:start;cursor:pointer}
.ea-source b{flex:none;min-width:18px;height:18px;display:grid;place-items:center;border-radius:var(--ea-radius-sm);background:var(--ea-surface);font-size:var(--ea-font-size-xs);color:var(--ea-muted)}
.ea-source span{flex:1;min-width:0;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.ea-source>svg{flex:none;margin-top:2px;color:var(--ea-faint)}
.ea-source-text{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}
.ea-source-verified{font-size:var(--ea-font-size-xs);color:var(--ea-accent-link)}
.ea-source-date{flex:none;margin-inline-start:auto;padding-inline-start:6px;font-size:var(--ea-font-size-xs);color:var(--ea-faint);white-space:nowrap}
.ea-source.ea-flash{border-color:var(--ea-accent)}

.ea-actions{display:flex;align-items:center;flex-wrap:wrap;gap:2px;margin-top:6px;margin-inline-start:-6px;color:var(--ea-faint)}
.ea-actions .ea-icon-btn{width:30px;height:30px;color:var(--ea-faint)}
/* Pressed: filled icon and a background, not only another colour. */
.ea-actions .ea-icon-btn[aria-pressed="true"]{color:var(--ea-accent-link);background:var(--ea-surface)}
.ea-actions .ea-icon-btn[aria-pressed="true"] svg{fill:currentColor}
.ea-actions.ea-actions-text{gap:6px 10px;margin-inline-start:0;margin-top:10px}
.ea-actions-text .ea-copy{margin-inline-start:auto}
.ea-rate{display:flex;align-items:center;flex-wrap:wrap;gap:6px 8px;font-size:var(--ea-font-size-sm);color:var(--ea-muted)}
.ea-rate-btn{display:inline-flex;align-items:center;gap:4px;min-width:48px;justify-content:center;font:inherit;font-weight:600;padding:3px 12px;
  border:1px solid var(--ea-accent-link);border-radius:var(--ea-radius-sm);background:var(--ea-bg);color:var(--ea-accent-link);cursor:pointer}
.ea-rate-btn:hover{background:var(--ea-surface)}
.ea-rate-btn[aria-pressed=true]{background:var(--ea-accent);border-color:var(--ea-accent);color:var(--ea-accent-text)}
.ea-rate-btn svg{display:none}
.ea-rate-btn[aria-pressed=true] svg{display:block}
.ea-note{font-size:var(--ea-font-size-xs);color:var(--ea-muted);margin-top:4px}
.ea-error{display:flex;align-items:center;gap:10px;flex-wrap:wrap;color:var(--ea-danger);font-size:var(--ea-font-size-sm);margin-top:4px}
.ea-error-alt{margin-top:12px;display:flex;flex-direction:column;gap:6px}
.ea-link-btn{font:inherit;font-size:var(--ea-font-size-sm);background:none;border:1px solid var(--ea-border);color:var(--ea-fg);border-radius:var(--ea-radius-sm);padding:3px 10px;cursor:pointer}
.ea-link-btn:hover{background:var(--ea-surface)}

/* history */
.ea-history{display:flex;flex-direction:column;gap:2px}
.ea-history-item{display:flex;align-items:center;gap:4px;border-radius:var(--ea-radius-md)}
.ea-history-item:hover{background:var(--ea-surface-2)}
.ea-history-open{flex:1;min-width:0;text-align:start;font:inherit;color:var(--ea-fg);background:none;border:0;padding:10px 12px;cursor:pointer;border-radius:var(--ea-radius-md)}
.ea-history-open span{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ea-history-open small{display:block;color:var(--ea-faint);font-size:var(--ea-font-size-xs)}
.ea-empty{color:var(--ea-muted);text-align:center;padding:32px 0}
/* sign-in screen (widgets for signed-in users only) */
.ea-signin{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;min-height:100%;padding:24px 12px;text-align:center}
.ea-signin-icon{display:grid;place-items:center;width:44px;height:44px;border-radius:50%;background:var(--ea-surface);color:var(--ea-accent-link)}
.ea-signin-text{margin:0;max-width:30em;overflow-wrap:anywhere}.ea-signin-text:focus{outline:none}.ea-signin-text:focus-visible{outline:2px solid var(--ea-focus);outline-offset:4px;border-radius:4px}
a.ea-signin-btn{padding:10px 22px;font-size:var(--ea-font-size);font-weight:600;text-decoration:none}
.ea-paused-head{min-height:0;padding:12px 8px 4px}
.ea-paused-under{display:flex;flex-direction:column;gap:14px;margin-top:12px}

/* error and status banner, above the composer */
.ea-banner{display:flex;align-items:flex-start;gap:6px;flex:none;margin:6px 12px 0;padding:7px 6px 7px 12px;background:var(--ea-surface);color:var(--ea-fg);
  font-size:var(--ea-font-size-sm);line-height:1.45;border-inline-start:3px solid var(--ea-danger);
  border-start-start-radius:0;border-end-start-radius:0;border-start-end-radius:var(--ea-radius-md);border-end-end-radius:var(--ea-radius-md)}
.ea-banner-text{flex:1;min-width:0;padding-top:2px;overflow-wrap:anywhere}
.ea-banner .ea-icon-btn{width:26px;height:26px}

/* composer */
.ea-footer{padding:8px 12px calc(10px + env(safe-area-inset-bottom,0px));flex:none}
.ea-composer{display:flex;align-items:flex-end;gap:6px;border:1px solid var(--ea-border);border-radius:var(--ea-radius-input);padding:6px 6px 6px 14px;background:var(--ea-bg);transition:border-color .12s}
.ea-composer:focus-within{border-color:var(--ea-composer-focus);box-shadow:0 0 0 1px var(--ea-composer-focus)}
.ea-input{flex:1;min-width:0;border:0;outline:0;resize:none;background:transparent;color:var(--ea-fg);font:inherit;line-height:1.5;max-height:150px;padding:5px 0;margin:0}
.ea-input:focus-visible{outline:none}
.ea-input::placeholder{color:var(--ea-faint);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ea-send{width:34px;height:34px;flex:none;border:0;border-radius:var(--ea-radius-control);cursor:pointer;display:grid;place-items:center;background:var(--ea-accent);color:var(--ea-accent-text);padding:0}
.ea-send:disabled{background:var(--ea-surface);color:var(--ea-faint);cursor:default}
.ea-mic{width:34px;height:34px;flex:none;border-radius:var(--ea-radius-control)}
.ea-mic-on{color:var(--ea-accent-text);background:var(--ea-accent)}
.ea-mic-on:hover{background:var(--ea-accent)}
@media (prefers-reduced-motion:no-preference){.ea-mic-on{animation:ea-pulse 1.4s ease-in-out infinite}}
.ea-attach{width:34px;height:34px;flex:none;border-radius:var(--ea-radius-control);margin-inline-start:-8px}
.ea-notes-btn{display:none;width:34px;height:34px;flex:none;border-radius:var(--ea-radius-control)}
.ea-tray{display:flex;flex-wrap:wrap;gap:8px;padding:0 2px 8px}
.ea-attach-hint{margin:0 2px 6px;font-size:var(--ea-font-size-xs);line-height:1.4;color:var(--ea-muted)}
.ea-tray-item{position:relative;width:56px;height:56px;border-radius:var(--ea-radius-md);overflow:hidden;border:1px solid var(--ea-border);background:var(--ea-surface)}
.ea-tray-item img{width:100%;height:100%;object-fit:cover;display:block}
.ea-tray-x{position:absolute;top:2px;inset-inline-end:2px;width:20px;height:20px;border-radius:50%;border:0;padding:0;display:grid;place-items:center;cursor:pointer;background:rgba(0,0,0,.6);color:#fff}
.ea-tray-x:focus-visible{outline:2px solid var(--ea-accent);outline-offset:1px}
.ea-tray-bad{border:2px solid var(--ea-danger)}
.ea-tray-error{flex-basis:100%;color:var(--ea-danger);font-size:var(--ea-font-size-xs);line-height:1.4}
.ea-tray-error p{margin:0}
.ea-count{margin:4px 4px 0;font-size:var(--ea-font-size-xs);color:var(--ea-muted);text-align:end;font-variant-numeric:tabular-nums}
.ea-images{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:6px;max-width:85%;margin-bottom:4px}
.ea-image{display:block;width:120px;height:90px;border-radius:var(--ea-radius-md);overflow:hidden;border:1px solid var(--ea-border);background:var(--ea-surface)}
.ea-image img{width:100%;height:100%;object-fit:cover;display:block}
.ea-image-missing{display:grid;place-items:center;font-size:var(--ea-font-size-xs);color:var(--ea-muted);text-align:center;padding:4px}
.ea-panel.ea-drop .ea-composer{border-color:var(--ea-accent);box-shadow:0 0 0 3px color-mix(in srgb,var(--ea-accent) 25%,transparent)}
@keyframes ea-pulse{50%{box-shadow:0 0 0 6px color-mix(in srgb,var(--ea-accent) 25%,transparent)}}
.ea-memory{border-top:1px solid var(--ea-border);margin-top:16px;padding-top:12px}
.ea-memory h3{font-size:14px;margin:0 0 4px}
.ea-memory-hint{color:var(--ea-muted);font-size:var(--ea-font-size-xs);margin:0 0 8px}
.ea-memory-list{list-style:none;margin:0 0 8px;padding:0}
.ea-memory-item{display:flex;align-items:center;gap:6px;justify-content:space-between;padding:4px 0 4px 2px;font-size:var(--ea-font-size-sm);border-radius:var(--ea-radius-sm)}
.ea-memory-item:hover{background:var(--ea-surface-2)}
.ea-memory .ea-empty{padding:4px 0 8px;text-align:start}
.ea-disclaimer{margin:7px 4px 0;font-size:var(--ea-font-size-sm);line-height:1.4;color:var(--ea-faint);text-align:var(--ea-disclaimer-align)}
.ea-disclaimer a,.ea-ack-text a{color:var(--ea-accent-link);text-decoration:underline;text-underline-offset:2px}
.ea-disclaimer a{white-space:nowrap}
.ea-disclaimer a svg,.ea-ack-text a svg{display:inline-block;width:.9em;height:.9em;margin-inline-start:2px;vertical-align:-.1em}
.ea-ack{display:flex;align-items:center;gap:10px 12px;flex-wrap:wrap;margin:0 0 8px;padding:10px 12px;border:1px solid var(--ea-border);border-radius:var(--ea-radius-sm);background:var(--ea-surface-2)}
/* A long text scrolls on its own, so the button stays in the panel on small screens; the padding keeps the focus ring of its links whole. */
.ea-ack-text{flex:1 1 12em;margin:-4px;padding:4px;font-size:var(--ea-font-size-sm);line-height:1.45;overflow-wrap:anywhere;max-height:25vh;overflow:auto}
.ea-ack-btn{flex:none;min-height:36px;font-weight:600}
/* tools, approvals, handoff, follow-ups */
.ea-tools{display:flex;flex-wrap:wrap;gap:6px;margin:0 0 8px}
.ea-tool{display:inline-flex;align-items:center;gap:6px;font-size:var(--ea-font-size-xs);color:var(--ea-muted);background:var(--ea-surface-2);border:1px solid var(--ea-border);border-radius:var(--ea-radius-pill);padding:3px 10px 3px 8px}
.ea-tool svg{flex:none}
.ea-tool-error{color:var(--ea-danger)}
.ea-spin{width:12px;height:12px;border-radius:50%;border:2px solid currentColor;border-right-color:transparent;animation:ea-rot .8s linear infinite;flex:none}
@keyframes ea-rot{to{transform:rotate(360deg)}}
@media (prefers-reduced-motion:reduce){.ea-spin{animation:none}}
.ea-confirm{border:1px solid var(--ea-border);border-radius:var(--ea-radius-md);padding:12px 14px;margin:4px 0 8px;background:var(--ea-surface-2)}
.ea-confirm p{margin:0 0 4px;font-size:var(--ea-font-size-xs);color:var(--ea-muted)}
.ea-confirm b{display:block;margin-bottom:6px}
.ea-confirm dl{margin:0 0 10px;display:grid;grid-template-columns:auto 1fr;gap:2px 10px;font-size:var(--ea-font-size-sm)}
.ea-confirm dt{color:var(--ea-muted)}
.ea-confirm dd{margin:0;overflow-wrap:anywhere}
.ea-confirm-row{display:flex;gap:8px}
.ea-btn{font:inherit;font-size:var(--ea-font-size-sm);border-radius:var(--ea-radius-sm);padding:6px 14px;cursor:pointer;border:1px solid var(--ea-border);background:var(--ea-bg);color:var(--ea-fg)}
.ea-btn:hover{background:var(--ea-surface)}
.ea-btn-primary{background:var(--ea-accent);color:var(--ea-accent-text);border-color:transparent}
.ea-btn-primary:hover{background:var(--ea-accent);filter:brightness(.95)}
.ea-btn:disabled{opacity:.5;cursor:default}
.ea-handoff{display:flex;flex-direction:column;align-items:flex-start;gap:8px;border-inline-start:3px solid var(--ea-accent);background:var(--ea-surface-2);padding:10px 12px;border-start-start-radius:0;border-end-start-radius:0;border-start-end-radius:var(--ea-radius-md);border-end-end-radius:var(--ea-radius-md);margin:6px 0;font-size:var(--ea-font-size-sm)}
.ea-handoff a{color:var(--ea-accent-link)}
.ea-handoff a svg{display:inline-block;width:.9em;height:.9em;margin-inline-start:3px;vertical-align:-.1em}
.ea-system{text-align:center;color:var(--ea-muted);font-size:var(--ea-font-size-xs);margin:4px 0}
.ea-author-dot{flex:none;align-self:center;width:8px;height:8px;border-radius:50%;background:var(--ea-accent)}
.ea-followups{display:flex;flex-direction:column;gap:6px;margin-top:10px}
.ea-followups-label{font-size:var(--ea-font-size-xs);font-weight:var(--ea-label-weight);color:var(--ea-label-color);text-transform:uppercase;letter-spacing:.04em}
.ea-followup{align-self:flex-start;max-width:100%;text-align:start;font:inherit;font-size:var(--ea-font-size-sm);color:var(--ea-fg);background:var(--ea-bg);border:1px solid var(--ea-border);border-radius:var(--ea-radius-md);padding:6px 12px;cursor:pointer}
.ea-followup:hover{background:var(--ea-surface-2);border-color:var(--ea-faint)}
/* help center tabs (Home, Messages, Help) */
.ea-tabs{display:flex;flex:none;border-top:1px solid var(--ea-border);padding:4px 8px calc(4px + env(safe-area-inset-bottom,0px));background:var(--ea-bg)}
.ea-tab{position:relative;flex:1;display:flex;flex-direction:column;align-items:center;gap:2px;padding:7px 4px 5px;border:0;background:none;border-radius:var(--ea-radius-md);cursor:pointer;
  color:var(--ea-muted);font:inherit;font-size:var(--ea-font-size-xs);font-weight:500;line-height:1.2}
@media (hover:hover){.ea-tab:hover{background:var(--ea-surface-2);color:var(--ea-fg)}}
/* Current tab: a bar and bold text, not only the colour. */
.ea-tab[aria-current=page]{color:var(--ea-accent-link);font-weight:650}
.ea-tab[aria-current=page]::before{content:"";position:absolute;top:-4px;inset-inline:22%;height:3px;background:currentColor;border-radius:0 0 2px 2px}
.ea-ask{display:flex;align-items:center;gap:12px;width:100%;text-align:start;font:inherit;color:var(--ea-fg);background:var(--ea-bg);
  border:1px solid var(--ea-border);border-radius:var(--ea-radius-md);padding:12px 12px 12px 16px;cursor:pointer;box-shadow:0 1px 2px rgba(16,24,40,.05)}
.ea-ask:hover{border-color:var(--ea-faint);background:var(--ea-surface-2)}
.ea-ask-text{flex:1;min-width:0;display:flex;flex-direction:column;gap:1px}
.ea-ask-text b{font-weight:600}
.ea-ask-text span{color:var(--ea-muted);font-size:var(--ea-font-size-sm);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ea-ask-go{flex:none;width:32px;height:32px;border-radius:var(--ea-radius-control);display:grid;place-items:center;background:var(--ea-accent);color:var(--ea-accent-text)}
.ea-search{display:flex;align-items:center;gap:8px;height:42px;padding:0 12px;border:1px solid var(--ea-border);border-radius:var(--ea-radius-md);background:var(--ea-surface-2);color:var(--ea-faint)}
.ea-search:focus-within{border-color:var(--ea-faint);background:var(--ea-bg)}
.ea-search svg{flex:none}
.ea-search-input{flex:1;min-width:0;border:0;outline:0;background:transparent;color:var(--ea-fg);font:inherit;padding:0;margin:0;height:100%}
.ea-search-input::placeholder{color:var(--ea-faint)}
.ea-search-input:focus-visible{outline:none}
/* Phones zoom into fields under 16px: at least 16px on touch and small screens. After the rules above, which reset the font. */
@media (pointer:coarse),(max-width:640px){.ea-input,.ea-search-input{font-size:max(16px,1em)}}
.ea-help{display:flex;flex-direction:column;gap:10px}
.ea-help-list{display:flex;flex-direction:column}
.ea-help-row{display:flex;align-items:center;gap:10px;width:100%;text-align:start;font:inherit;color:var(--ea-fg);background:none;border:0;
  border-bottom:1px solid var(--ea-border);padding:12px 6px;cursor:pointer}
.ea-help-row:last-child{border-bottom:0}
.ea-help-row:hover{background:var(--ea-surface-2)}
.ea-help-row svg{flex:none;color:var(--ea-faint)}
.ea-panel[dir=rtl] .ea-help-row svg,.ea-panel[dir=rtl] [data-role=back] svg{transform:scaleX(-1)}
.ea-panel[dir=rtl] :is(p,h1,h2,h3,h4,li,b,span,small,input,textarea){unicode-bidi:plaintext}
.ea-help-row-text{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}
.ea-help-row-text b{font-weight:600}
.ea-help-row-text span{color:var(--ea-muted);font-size:var(--ea-font-size-sm);line-height:1.4}
.ea-help-snippet{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.ea-more{align-self:center;margin-top:10px}
.ea-loading{justify-content:center;padding:28px 0}
.ea-article{padding:4px 4px 12px}
.ea-article h2{margin:0 0 4px;font-size:20px;line-height:1.3;font-weight:650;letter-spacing:-.01em}
.ea-article h2:focus{outline:none}
.ea-article-date{color:var(--ea-faint);font-size:var(--ea-font-size-xs);margin-bottom:12px}
.ea-article .ea-content{margin-top:10px}
.ea-article .ea-link-card{margin-top:16px}
.ea-article-ask{margin-top:20px;padding-top:16px;border-top:1px solid var(--ea-border);display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;color:var(--ea-muted)}
.ea-history-new{width:100%;margin-bottom:10px;padding:9px 14px}
/* files in the tray and on messages */
.ea-tray-item.ea-tray-file{width:auto;max-width:240px;display:flex;align-items:center;padding:0 32px 0 8px;background:var(--ea-bg)}
.ea-file{display:flex;max-width:260px;text-align:start;font:inherit;color:var(--ea-fg);background:var(--ea-bg);border:1px solid var(--ea-border);border-radius:var(--ea-radius-md);padding:8px 12px 8px 8px;cursor:pointer}
.ea-file:hover{background:var(--ea-surface-2)}
.ea-file-label{display:flex;align-items:center;gap:10px;min-width:0}
.ea-file-icon{flex:none;width:34px;height:34px;border-radius:var(--ea-radius-sm);display:grid;place-items:center;background:var(--ea-accent);color:var(--ea-accent-text)}
.ea-file-icon svg{width:18px;height:18px}
.ea-file-text{min-width:0;display:flex;flex-direction:column;line-height:1.3}
.ea-file-text b{font-size:var(--ea-font-size-sm);font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ea-file-text small{font-size:var(--ea-font-size-xs);color:var(--ea-faint)}
/* Structural variants: host attributes set by presets (presets.ts) or theme settings. */
:host([data-ea-header=solid]){--ea-header-bg:var(--ea-accent);--ea-header-fg:var(--ea-accent-text);--ea-header-border:transparent;
  --ea-header-button:var(--ea-accent-text);--ea-header-button-hover:color-mix(in srgb,var(--ea-accent-text) 16%,transparent)}
:host([data-ea-header=solid]) .ea-header{min-height:64px}
:host([data-ea-header=solid]) .ea-title-sub{color:inherit}
/* On the brand colour the focus ring takes the header's text colour, which contrasts with it by design. */
:host([data-ea-header=solid]) :is(.ea-header,.ea-menu-wrap)>button:focus-visible{outline-color:var(--ea-header-fg)}
:host([data-ea-header=solid]) .ea-avatar{width:36px;height:36px;border-radius:var(--ea-avatar-radius);background:transparent;color:inherit;box-shadow:inset 0 0 0 2px currentColor}
:host([data-ea-suggestions=list]) :is(.ea-suggestions,.ea-followups,.ea-links){gap:0}
:host([data-ea-suggestions=list]) :is(.ea-suggestion,.ea-followup){align-self:stretch;border:0;border-bottom:1px solid var(--ea-border);
  border-radius:0;background:transparent;padding:12px 4px;color:var(--ea-accent-link);font-weight:600}
:host([data-ea-suggestions=list]) :is(.ea-suggestion,.ea-followup):hover{background:transparent;text-decoration:underline}
:host([data-ea-suggestions=list]) .ea-suggestion svg{color:var(--ea-accent-link)}
/* Link cards become rows aligned with the suggestion rows. */
:host([data-ea-suggestions=list]) .ea-links .ea-link-card{gap:10px;border:0;border-bottom:1px solid var(--ea-border);border-radius:0;background:transparent;padding:12px 4px;color:var(--ea-accent-link)}
:host([data-ea-suggestions=list]) .ea-links .ea-link-card:hover{background:transparent}
:host([data-ea-suggestions=list]) .ea-links .ea-link-card:hover b{text-decoration:underline}
:host([data-ea-messages=boxed]) .ea-msg-assistant .ea-content{background:var(--ea-surface);border-inline-start:4px solid var(--ea-accent-link);
  padding:10px 14px;border-radius:var(--ea-radius-sm)}
/* Very short viewports (400% zoom, landscape phones): compact header, notes behind a button. */
@media (max-height:480px){
  .ea-header,:host([data-ea-header=solid]) .ea-header{min-height:44px;padding-block:3px}
  .ea-avatar{display:none}
  .ea-body{padding-top:10px}
  .ea-footer{padding-top:6px}
  .ea-notes-btn{display:grid}
  .ea-disclaimer:not(.ea-notes-open){display:none}
}
/* Windows high-contrast and other forced-colour modes: keep shapes and focus visible. */
@media (forced-colors: active){.ea-panel,.ea-composer,.ea-suggestion,.ea-followup,.ea-notice,.ea-link-card,.ea-ask,.ea-search,.ea-file,.ea-menu,.ea-msg-user .ea-bubble,.ea-signin-btn,.ea-ack{border:1px solid CanvasText}
  .ea-tab[aria-current=page],.ea-actions [aria-pressed=true],.ea-rate-btn[aria-pressed=true]{outline:2px solid Highlight;outline-offset:1px}
  .ea-tab[aria-current=page]::before{background:Highlight}
  .ea-send{border:1px solid ButtonText;forced-color-adjust:none;background:ButtonText;color:ButtonFace}.ea-composer:focus-within{outline:2px solid Highlight}}
`;

/** The launcher badge for replies from a person, written before the panel (and its styles) exist. */
export const UNREAD_STYLES = /* css */ `
.ea-badge{position:absolute;top:-4px;inset-inline-end:-4px;min-width:20px;height:20px;padding:0 5px;box-sizing:border-box;border-radius:10px;
background:#b42318;color:#fff;font:700 12px/20px system-ui,sans-serif;text-align:center;box-shadow:0 0 0 2px var(--ea-bg,#fff);pointer-events:none}
.ea-unread-sr{position:absolute;width:1px;height:1px;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
@media (forced-colors:active){.ea-badge{border:1px solid CanvasText}}
`;
