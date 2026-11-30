/** All widget CSS lives in the Shadow DOM, so host page styles cannot leak in or out. */
export const STYLES = /* css */ `
:host{all:initial}
*,*::before,*::after{box-sizing:border-box}
.ea-panel{
  --ea-bg:#ffffff;--ea-fg:#16181d;--ea-muted:#5f6672;--ea-faint:#6b7280;--ea-border:#e4e6ea;--ea-surface:#f3f4f6;
  --ea-surface-2:#f8f9fa;--ea-code-bg:#f3f4f6;--ea-shadow:0 12px 48px rgba(16,24,40,.18),0 2px 8px rgba(16,24,40,.08);
  --ea-danger:#b42318;--ea-focus:var(--ea-accent);--ea-scroll:rgba(16,24,40,.22);--ea-scroll-hover:rgba(16,24,40,.38);color-scheme:light;
  position:fixed;bottom:88px;right:20px;width:400px;height:min(680px,calc(100vh - 108px));height:min(680px,calc(100dvh - 108px));
  display:flex;flex-direction:column;background:var(--ea-bg);color:var(--ea-fg);border:1px solid var(--ea-border);
  border-radius:var(--ea-radius);box-shadow:var(--ea-shadow);overflow:hidden;
  font:14.5px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue","Noto Sans","PingFang SC","Hiragino Sans","Microsoft YaHei",sans-serif;
  -webkit-font-smoothing:antialiased;text-align:start;opacity:0;transform:translateY(12px) scale(.98);
  transform-origin:bottom right;transition:opacity .16s ease,transform .16s ease,width .2s ease,height .2s ease;pointer-events:none;visibility:hidden}
.ea-panel.ea-left{right:auto;left:20px;transform-origin:bottom left}
.ea-panel.ea-open{opacity:1;transform:none;pointer-events:auto;visibility:visible}
.ea-panel.ea-expanded{width:min(760px,calc(100vw - 40px));height:calc(100vh - 108px);height:calc(100dvh - 108px)}
.ea-panel.ea-dark{--ea-bg:#17181b;--ea-fg:#ececee;--ea-muted:#a4a8b1;--ea-faint:#8e939c;--ea-border:#2c2e33;--ea-surface:#25272c;
  --ea-surface-2:#1e2024;--ea-code-bg:#222429;--ea-shadow:0 12px 48px rgba(0,0,0,.5);--ea-danger:#f97066;
  --ea-scroll:rgba(255,255,255,.2);--ea-scroll-hover:rgba(255,255,255,.34);color-scheme:dark}
/* Scrollbars: thin, theme-coloured, no arrow buttons (the system default is a light bar with arrows, also in dark mode). */
.ea-panel ::-webkit-scrollbar{width:10px;height:10px}
.ea-panel ::-webkit-scrollbar-track,.ea-panel ::-webkit-scrollbar-corner{background:transparent}
.ea-panel ::-webkit-scrollbar-button{display:none;width:0;height:0}
.ea-panel ::-webkit-scrollbar-thumb{background:var(--ea-scroll);border-radius:10px;border:3px solid transparent;background-clip:padding-box}
.ea-panel ::-webkit-scrollbar-thumb:hover{background:var(--ea-scroll-hover);background-clip:padding-box}
@supports not selector(::-webkit-scrollbar){.ea-panel *{scrollbar-width:thin;scrollbar-color:var(--ea-scroll) transparent}}
@media (max-width:640px){
  .ea-panel,.ea-panel.ea-expanded{inset:0;width:100%;height:100%;border-radius:0;border:0;transform:translateY(16px)}
  .ea-panel.ea-open{transform:none}
  .ea-expand{display:none!important}
}
/* inline mode: fills the host element, sits in the page flow */
.ea-panel.ea-inline,.ea-panel.ea-inline.ea-open{position:relative;inset:auto;width:100%;height:100%;min-height:360px;
  border-radius:var(--ea-radius);border:1px solid var(--ea-border);box-shadow:none;transform:none;transition:none}
@media (prefers-reduced-motion:reduce){.ea-panel{transition:none}}
.ea-panel [hidden]{display:none!important}
.ea-sr{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}

/* header */
.ea-header{display:flex;align-items:center;gap:6px;padding:10px 10px 10px 16px;border-bottom:1px solid var(--ea-border);min-height:54px;flex:none}
.ea-title{flex:1;min-width:0;display:flex;align-items:center;gap:10px;font-weight:600;font-size:15px}
.ea-title span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ea-avatar{width:30px;height:30px;border-radius:9px;background:var(--ea-accent);color:var(--ea-accent-text);display:grid;place-items:center;flex:none;overflow:hidden}
.ea-avatar.ea-avatar-img{background:transparent;border-radius:8px}
.ea-look-icon{display:grid;place-items:center}
.ea-look-img{display:block;object-fit:contain}
.ea-icon-btn{width:34px;height:34px;border:0;background:transparent;color:var(--ea-muted);border-radius:8px;display:grid;place-items:center;cursor:pointer;padding:0;flex:none}
.ea-icon-btn:hover{background:var(--ea-surface);color:var(--ea-fg)}
.ea-icon-btn[hidden]{display:none}
button:focus-visible,a:focus-visible,textarea:focus-visible{outline:2px solid var(--ea-focus);outline-offset:2px}

/* body */
.ea-body{flex:1;min-height:0;overflow-y:auto;overscroll-behavior:contain;scroll-behavior:smooth;padding:16px 16px 8px}
@media (prefers-reduced-motion:reduce){.ea-body{scroll-behavior:auto}}
.ea-welcome{display:flex;flex-direction:column;gap:14px;padding:14px 4px 8px}
.ea-welcome h2{margin:0 0 2px;font-size:22px;line-height:1.3;font-weight:650;letter-spacing:-.015em}
.ea-notice{display:flex;align-items:flex-start;gap:10px;padding:12px 14px;border:1px solid var(--ea-border);border-radius:12px;
  background:var(--ea-surface-2);color:var(--ea-fg);text-decoration:none;font-size:13.5px;line-height:1.45}
.ea-notice>svg:first-child{flex:none;color:var(--ea-accent-link);margin-top:1px}
.ea-notice>svg:last-child:not(:first-child){flex:none;color:var(--ea-faint);margin-inline-start:auto;margin-top:2px}
a.ea-notice:hover{border-color:var(--ea-faint)}
.ea-notice-text{flex:1;min-width:0;overflow-wrap:anywhere}
.ea-links{display:flex;flex-direction:column;gap:8px}
.ea-link-card{display:flex;align-items:center;gap:12px;padding:12px 14px;border:1px solid var(--ea-border);border-radius:12px;color:var(--ea-fg);text-decoration:none;background:var(--ea-bg)}
.ea-link-card:hover{background:var(--ea-surface-2);border-color:var(--ea-faint)}
.ea-link-card svg{flex:none;color:var(--ea-accent-link)}
.ea-link-text{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px;overflow-wrap:anywhere}
.ea-link-text b{font-weight:600}
.ea-link-text span{color:var(--ea-muted);font-size:13px;line-height:1.4}
.ea-suggestions{display:flex;flex-direction:column;gap:8px;margin-top:4px}
.ea-suggestion{text-align:start;font:inherit;color:var(--ea-fg);background:var(--ea-bg);border:1px solid var(--ea-border);border-radius:12px;padding:10px 14px;cursor:pointer;display:flex;align-items:center;justify-content:space-between;gap:8px}
.ea-suggestion:hover{background:var(--ea-surface-2);border-color:var(--ea-faint)}
.ea-suggestion svg{flex:none;color:var(--ea-faint)}

.ea-msg{margin:0 0 18px;display:flex;flex-direction:column}
.ea-msg-user{align-items:flex-end}
.ea-bubble{max-width:85%;background:var(--ea-surface);padding:9px 14px;border-radius:18px;white-space:pre-wrap;overflow-wrap:anywhere}
.ea-msg-assistant .ea-content{overflow-wrap:anywhere;min-height:1.5em}
.ea-content>:first-child{margin-top:0}.ea-content>:last-child{margin-bottom:0}
.ea-content p{margin:0 0 10px}
.ea-content h3,.ea-content h4{margin:14px 0 6px;font-size:15px;line-height:1.35}
.ea-content ul,.ea-content ol{margin:0 0 10px;padding-inline-start:22px}
.ea-content li{margin:3px 0}
.ea-content a{color:var(--ea-accent-link);text-decoration:underline;text-underline-offset:2px}
.ea-content code{font:12.5px/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;background:var(--ea-code-bg);padding:1px 5px;border-radius:5px}
.ea-content pre{background:var(--ea-code-bg);padding:10px 12px;border-radius:10px;overflow-x:auto;margin:0 0 10px}
.ea-content pre code{background:none;padding:0;white-space:pre}
.ea-content blockquote{margin:0 0 10px;padding-inline-start:12px;border-inline-start:3px solid var(--ea-border);color:var(--ea-muted)}
.ea-content hr{border:0;border-top:1px solid var(--ea-border);margin:12px 0}
.ea-table{overflow-x:auto;margin:0 0 10px}
.ea-content table{border-collapse:collapse;font-size:13.5px}
.ea-content th,.ea-content td{border:1px solid var(--ea-border);padding:5px 8px;text-align:start;vertical-align:top}
.ea-content th{background:var(--ea-surface-2)}
.ea-cite{display:inline-grid;place-items:center;min-width:17px;height:17px;padding:0 4px;margin:0 1px;border-radius:9px;font-size:10.5px;font-weight:600;
  line-height:1;vertical-align:2px;background:var(--ea-surface);color:var(--ea-muted);text-decoration:none!important;border:0;cursor:pointer;font-family:inherit}
.ea-content .ea-cite{color:var(--ea-muted)}
a.ea-cite:hover,button.ea-cite:hover,.ea-content a.ea-cite:hover{background:var(--ea-accent);color:var(--ea-accent-text)}
.ea-caret::after{content:"";display:inline-block;width:7px;height:15px;margin-inline-start:2px;vertical-align:-2px;background:var(--ea-fg);opacity:.55;animation:ea-blink 1s steps(2) infinite}
@keyframes ea-blink{50%{opacity:0}}
.ea-status{display:flex;align-items:center;gap:8px;color:var(--ea-muted);font-size:13.5px}
.ea-dots{display:inline-flex;gap:3px}
.ea-dots i{width:5px;height:5px;border-radius:50%;background:currentColor;animation:ea-bounce 1.2s infinite ease-in-out}
.ea-dots i:nth-child(2){animation-delay:.15s}.ea-dots i:nth-child(3){animation-delay:.3s}
@keyframes ea-bounce{0%,80%,100%{opacity:.3;transform:translateY(0)}40%{opacity:1;transform:translateY(-3px)}}
@media (prefers-reduced-motion:reduce){.ea-dots i,.ea-caret::after{animation:none}}

.ea-sources{margin-top:10px;display:flex;flex-direction:column;gap:6px}
.ea-sources-label{font-size:12px;font-weight:600;color:var(--ea-muted);text-transform:uppercase;letter-spacing:.04em}
.ea-source{display:flex;gap:8px;align-items:flex-start;padding:7px 10px;border:1px solid var(--ea-border);border-radius:10px;color:inherit;text-decoration:none;font-size:13px;background:var(--ea-bg)}
a.ea-source:hover,button.ea-source:hover{background:var(--ea-surface-2)}
button.ea-source{font:inherit;font-size:13px;width:100%;text-align:start;cursor:pointer}
.ea-source b{flex:none;min-width:18px;height:18px;display:grid;place-items:center;border-radius:9px;background:var(--ea-surface);font-size:11px;color:var(--ea-muted)}
.ea-source span{flex:1;min-width:0;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.ea-source-text{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}
.ea-source-verified{font-size:12px;color:var(--ea-accent-link)}
.ea-source-date{flex:none;margin-inline-start:auto;padding-inline-start:6px;font-size:12px;color:var(--ea-faint);white-space:nowrap}
.ea-source.ea-flash{border-color:var(--ea-accent)}

.ea-actions{display:flex;gap:2px;margin-top:6px;margin-inline-start:-6px;color:var(--ea-faint)}
.ea-actions .ea-icon-btn{width:30px;height:30px;color:var(--ea-faint)}
.ea-actions .ea-icon-btn[aria-pressed="true"]{color:var(--ea-accent-link)}
.ea-note{font-size:12.5px;color:var(--ea-muted);margin-top:4px}
.ea-error{display:flex;align-items:center;gap:10px;flex-wrap:wrap;color:var(--ea-danger);font-size:13.5px;margin-top:4px}
.ea-link-btn{font:inherit;font-size:13px;background:none;border:1px solid var(--ea-border);color:var(--ea-fg);border-radius:8px;padding:3px 10px;cursor:pointer}
.ea-link-btn:hover{background:var(--ea-surface)}

/* history */
.ea-history{display:flex;flex-direction:column;gap:2px}
.ea-history-item{display:flex;align-items:center;gap:4px;border-radius:10px}
.ea-history-item:hover{background:var(--ea-surface-2)}
.ea-history-open{flex:1;min-width:0;text-align:start;font:inherit;color:var(--ea-fg);background:none;border:0;padding:10px 12px;cursor:pointer;border-radius:10px}
.ea-history-open span{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ea-history-open small{display:block;color:var(--ea-faint);font-size:12px}
.ea-empty{color:var(--ea-muted);text-align:center;padding:32px 0}

/* composer */
.ea-footer{padding:8px 12px 10px;flex:none}
.ea-composer{display:flex;align-items:flex-end;gap:6px;border:1px solid var(--ea-border);border-radius:22px;padding:6px 6px 6px 14px;background:var(--ea-bg);transition:border-color .12s}
.ea-composer:focus-within{border-color:var(--ea-faint)}
.ea-input{flex:1;min-width:0;border:0;outline:0;resize:none;background:transparent;color:var(--ea-fg);font:inherit;line-height:1.5;max-height:150px;padding:5px 0;margin:0}
.ea-input:focus-visible{outline:none}
.ea-input::placeholder{color:var(--ea-faint)}
.ea-send{width:34px;height:34px;flex:none;border:0;border-radius:50%;cursor:pointer;display:grid;place-items:center;background:var(--ea-accent);color:var(--ea-accent-text);padding:0}
.ea-send:disabled{background:var(--ea-surface);color:var(--ea-faint);cursor:default}
.ea-mic{width:34px;height:34px;flex:none;border-radius:50%}
.ea-mic-on{color:var(--ea-accent-text);background:var(--ea-accent)}
.ea-mic-on:hover{background:var(--ea-accent)}
@media (prefers-reduced-motion:no-preference){.ea-mic-on{animation:ea-pulse 1.4s ease-in-out infinite}}
.ea-attach{width:34px;height:34px;flex:none;border-radius:50%;margin-inline-start:-8px}
.ea-tray{display:flex;flex-wrap:wrap;gap:8px;padding:0 2px 8px}
.ea-tray-item{position:relative;width:56px;height:56px;border-radius:10px;overflow:hidden;border:1px solid var(--ea-border);background:var(--ea-surface)}
.ea-tray-item img{width:100%;height:100%;object-fit:cover;display:block}
.ea-tray-x{position:absolute;top:2px;right:2px;width:20px;height:20px;border-radius:50%;border:0;padding:0;display:grid;place-items:center;cursor:pointer;background:rgba(0,0,0,.6);color:#fff}
.ea-tray-x:focus-visible{outline:2px solid var(--ea-accent);outline-offset:1px}
.ea-images{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:6px;max-width:85%;margin-bottom:4px}
.ea-image{display:block;width:120px;height:90px;border-radius:12px;overflow:hidden;border:1px solid var(--ea-border);background:var(--ea-surface)}
.ea-image img{width:100%;height:100%;object-fit:cover;display:block}
.ea-image-missing{display:grid;place-items:center;font-size:12px;color:var(--ea-muted);text-align:center;padding:4px}
.ea-panel.ea-drop .ea-composer{border-color:var(--ea-accent);box-shadow:0 0 0 3px color-mix(in srgb,var(--ea-accent) 25%,transparent)}
@keyframes ea-pulse{50%{box-shadow:0 0 0 6px color-mix(in srgb,var(--ea-accent) 25%,transparent)}}
.ea-memory{border-top:1px solid var(--ea-border);margin-top:16px;padding-top:12px}
.ea-memory h3{font-size:14px;margin:0 0 4px}
.ea-memory-hint{color:var(--ea-muted);font-size:12.5px;margin:0 0 8px}
.ea-memory-list{list-style:none;margin:0 0 8px;padding:0}
.ea-memory-item{display:flex;align-items:center;gap:6px;justify-content:space-between;padding:4px 0 4px 2px;font-size:13.5px;border-radius:8px}
.ea-memory-item:hover{background:var(--ea-surface-2)}
.ea-memory .ea-empty{padding:4px 0 8px;text-align:start}
.ea-disclaimer{margin:7px 4px 0;font-size:11.5px;line-height:1.4;color:var(--ea-faint);text-align:center}
/* tools, approvals, handoff, follow-ups */
.ea-tools{display:flex;flex-wrap:wrap;gap:6px;margin:0 0 8px}
.ea-tool{display:inline-flex;align-items:center;gap:6px;font-size:12.5px;color:var(--ea-muted);background:var(--ea-surface-2);border:1px solid var(--ea-border);border-radius:999px;padding:3px 10px 3px 8px}
.ea-tool svg{flex:none}
.ea-tool-error{color:var(--ea-danger)}
.ea-spin{width:12px;height:12px;border-radius:50%;border:2px solid currentColor;border-right-color:transparent;animation:ea-rot .8s linear infinite;flex:none}
@keyframes ea-rot{to{transform:rotate(360deg)}}
@media (prefers-reduced-motion:reduce){.ea-spin{animation:none}}
.ea-confirm{border:1px solid var(--ea-border);border-radius:12px;padding:12px 14px;margin:4px 0 8px;background:var(--ea-surface-2)}
.ea-confirm p{margin:0 0 4px;font-size:12.5px;color:var(--ea-muted)}
.ea-confirm b{display:block;margin-bottom:6px}
.ea-confirm dl{margin:0 0 10px;display:grid;grid-template-columns:auto 1fr;gap:2px 10px;font-size:13px}
.ea-confirm dt{color:var(--ea-muted)}
.ea-confirm dd{margin:0;overflow-wrap:anywhere}
.ea-confirm-row{display:flex;gap:8px}
.ea-btn{font:inherit;font-size:13.5px;border-radius:9px;padding:6px 14px;cursor:pointer;border:1px solid var(--ea-border);background:var(--ea-bg);color:var(--ea-fg)}
.ea-btn:hover{background:var(--ea-surface)}
.ea-btn-primary{background:var(--ea-accent);color:var(--ea-accent-text);border-color:transparent}
.ea-btn-primary:hover{background:var(--ea-accent);filter:brightness(.95)}
.ea-btn:disabled{opacity:.5;cursor:default}
.ea-handoff{display:flex;flex-direction:column;align-items:flex-start;gap:8px;border-inline-start:3px solid var(--ea-accent);background:var(--ea-surface-2);padding:10px 12px;border-radius:0 10px 10px 0;margin:6px 0;font-size:13.5px}
.ea-handoff a{color:var(--ea-accent-link)}
.ea-system{text-align:center;color:var(--ea-muted);font-size:12.5px;margin:4px 0}
.ea-author{display:flex;align-items:center;gap:6px;font-size:12.5px;font-weight:600;color:var(--ea-muted);margin-bottom:2px}
.ea-author-dot{width:8px;height:8px;border-radius:50%;background:var(--ea-accent)}
.ea-followups{display:flex;flex-direction:column;gap:6px;margin-top:10px}
.ea-followups-label{font-size:12px;font-weight:600;color:var(--ea-muted);text-transform:uppercase;letter-spacing:.04em}
.ea-followup{align-self:flex-start;max-width:100%;text-align:start;font:inherit;font-size:13.5px;color:var(--ea-fg);background:var(--ea-bg);border:1px solid var(--ea-border);border-radius:10px;padding:6px 12px;cursor:pointer}
.ea-followup:hover{background:var(--ea-surface-2);border-color:var(--ea-faint)}
.ea-banner{margin:8px 16px 0;padding:8px 12px;border-radius:10px;background:var(--ea-surface);color:var(--ea-muted);font-size:13px}
/* help center tabs (Home, Messages, Help) */
.ea-tabs{display:flex;flex:none;border-top:1px solid var(--ea-border);padding:4px 8px calc(4px + env(safe-area-inset-bottom,0px));background:var(--ea-bg)}
.ea-tab{flex:1;display:flex;flex-direction:column;align-items:center;gap:2px;padding:7px 4px 5px;border:0;background:none;border-radius:10px;cursor:pointer;
  color:var(--ea-muted);font:inherit;font-size:12px;font-weight:500;line-height:1.2}
@media (hover:hover){.ea-tab:hover{background:var(--ea-surface-2);color:var(--ea-fg)}}
.ea-tab[aria-current=page]{color:var(--ea-accent-link);font-weight:650}
.ea-ask{display:flex;align-items:center;gap:12px;width:100%;text-align:start;font:inherit;color:var(--ea-fg);background:var(--ea-bg);
  border:1px solid var(--ea-border);border-radius:14px;padding:12px 12px 12px 16px;cursor:pointer;box-shadow:0 1px 2px rgba(16,24,40,.05)}
.ea-ask:hover{border-color:var(--ea-faint);background:var(--ea-surface-2)}
.ea-ask-text{flex:1;min-width:0;display:flex;flex-direction:column;gap:1px}
.ea-ask-text b{font-weight:600}
.ea-ask-text span{color:var(--ea-muted);font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ea-ask-go{flex:none;width:32px;height:32px;border-radius:50%;display:grid;place-items:center;background:var(--ea-accent);color:var(--ea-accent-text)}
.ea-search{display:flex;align-items:center;gap:8px;height:42px;padding:0 12px;border:1px solid var(--ea-border);border-radius:12px;background:var(--ea-surface-2);color:var(--ea-faint)}
.ea-search:focus-within{border-color:var(--ea-faint);background:var(--ea-bg)}
.ea-search svg{flex:none}
.ea-search-input{flex:1;min-width:0;border:0;outline:0;background:transparent;color:var(--ea-fg);font:inherit;padding:0;margin:0;height:100%}
.ea-search-input::placeholder{color:var(--ea-faint)}
.ea-search-input:focus-visible{outline:none}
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
.ea-help-row-text span{color:var(--ea-muted);font-size:13px;line-height:1.4}
.ea-help-snippet{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.ea-more{align-self:center;margin-top:10px}
.ea-loading{justify-content:center;padding:28px 0}
.ea-article{padding:4px 4px 12px}
.ea-article h2{margin:0 0 4px;font-size:20px;line-height:1.3;font-weight:650;letter-spacing:-.01em}
.ea-article h2:focus{outline:none}
.ea-article-date{color:var(--ea-faint);font-size:12.5px;margin-bottom:12px}
.ea-article .ea-content{margin-top:10px}
.ea-article .ea-link-card{margin-top:16px}
.ea-article-ask{margin-top:20px;padding-top:16px;border-top:1px solid var(--ea-border);display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;color:var(--ea-muted)}
.ea-history-new{width:100%;margin-bottom:10px;padding:9px 14px}
/* files in the tray and on messages */
.ea-tray-item.ea-tray-file{width:auto;max-width:240px;display:flex;align-items:center;padding:0 32px 0 8px;background:var(--ea-bg)}
.ea-file{display:flex;max-width:260px;text-align:start;font:inherit;color:var(--ea-fg);background:var(--ea-bg);border:1px solid var(--ea-border);border-radius:12px;padding:8px 12px 8px 8px;cursor:pointer}
.ea-file:hover{background:var(--ea-surface-2)}
.ea-file-label{display:flex;align-items:center;gap:10px;min-width:0}
.ea-file-icon{flex:none;width:34px;height:34px;border-radius:9px;display:grid;place-items:center;background:var(--ea-accent);color:var(--ea-accent-text)}
.ea-file-icon svg{width:18px;height:18px}
.ea-file-text{min-width:0;display:flex;flex-direction:column;line-height:1.3}
.ea-file-text b{font-size:13.5px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ea-file-text small{font-size:12px;color:var(--ea-faint)}
/* Windows high-contrast and other forced-colour modes: keep shapes and focus visible. */
@media (forced-colors: active){.ea-panel,.ea-composer,.ea-suggestion,.ea-followup,.ea-notice,.ea-link-card,.ea-ask,.ea-search,.ea-file,.ea-msg-user .ea-bubble{border:1px solid CanvasText}.ea-tab[aria-current=page]{outline:2px solid Highlight}.ea-send{border:1px solid ButtonText;forced-color-adjust:none;background:ButtonText;color:ButtonFace}.ea-composer:focus-within{outline:2px solid Highlight}}
`;
