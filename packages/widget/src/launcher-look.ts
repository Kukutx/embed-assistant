/**
 * The button styles and moving hints of 1.0.47 (theme launcherStyle, launcherSize, teaserMode, teaserOnHover,
 * iconUrlAnimated): a file of its own, which the loader fetches only for a widget the server marks (`launcherLook`), so
 * the default button weighs what it weighed before. It restyles the button the loader and the chat UI draw (classes and
 * rules only), and shows the hint itself, except a hint shown once without hover: the loader's, as before.
 *
 * What starts by itself happens once in a browser tab (WCAG 2.2.2): the moving image plays for 5 seconds after the
 * button shows, and longer only beside a rotating hint (it has its close button), or on hover; the hint rotates 3 rounds
 * at most, and its line stays while the pointer is on it or the focus in it. Once a hint has shown, or its close button,
 * a press on it or opening the chat ended it, later pages of the tab show the still button. Under reduced motion nothing
 * moves. What shows on hover also shows on keyboard focus (not when the chat gives the focus back), stays while the
 * pointer or the focus is on the button or on it, with no timer of its own, and goes with Esc (WCAG 1.4.13); a rotation
 * waits for it to go. No hint while paused, when the page opens the chat at load, or when the page's own hint is empty
 * (`data-teaser=""`); one for signed-in people only shows the greeting alone.
 */
import type { PublicWidgetConfig } from "@m-ai-a/protocol";
import type { Locale } from "./i18n/index.js";
import { LAUNCHER_TEXTS, ships } from "./i18n/launcher.js";
import { ASK_TEXTS } from "./i18n/look.js";
import { localized } from "./i18n/versions.js";
import { SYSTEM_FONT } from "./presets.js";
import { safeImageUrl, type LauncherLook } from "./shared.js";
import { setStyle } from "./theme-base.js";

/** Each line of a rotating hint, the pause after a round, the rounds a page, the moving image without a hint, the hover's linger (ms). */
export const LINE_MS = 4000;
export const PAUSE_MS = 8000;
export const ROUNDS = 3;
export const MOTION_MS = 5000;
export const LEAVE_MS = 1000;

const FONT = `var(--ga-font,${SYSTEM_FONT})`;
const SHADOW = "var(--ga-launcher-shadow,0 6px 24px rgba(0,0,0,.18),0 2px 6px rgba(0,0,0,.12))";
const CARD_SHADOW = "0 8px 28px rgba(16,24,40,.18),0 1px 4px rgba(16,24,40,.1)";
const ACCENT_BG = "var(--ga-launcher-bg,var(--ga-accent))";
const ACCENT_FG = "var(--ga-launcher-fg,var(--ga-accent-text))";
const SIZE = "var(--ga-launcher-size,56px)";
// The ring of a picture button, inside its size (an image draws it as its own border and padding): the button keeps
// the page's offsets, and the focus ring outside it stays distinct from it. The halo is the loader's focus ring.
const RING = "inset 0 0 0 2px var(--ga-accent),inset 0 0 0 4px var(--ga-bg,#fff)";
const HALO = "0 0 0 2px var(--ga-focus-halo,#fff),0 0 0 7px var(--ga-focus-halo,#fff)";

/**
 * The rules of the styles (`size`: the rule of a size besides 56 px); the button keeps the loader's rules, these win by
 * specificity (`:host` first). The picture with text keeps its picture in the window's corner in either direction of
 * the page (`rtl`), its bubble on the page's side of it. Every hint shows above the button, as the loader's does. The
 * button text and each line of a hint run in the direction of their own text (a hint in Italian on a right-to-left page
 * ends with its question mark).
 */
function lookCss(side: string, rtl: boolean, size: string): string {
  const dir = (side == "left") != rtl ? "row" : "row-reverse";
  return /* css */ `${size}
:host .ga-launcher.ga-pill{height:calc(${SIZE} - 4px)}
:host .ga-l-icon .ga-look-icon svg,:host .ga-l-icon .ga-look-img,:host .ga-l-avatar .ga-look-icon svg,:host .ga-l-capsule .ga-look-icon svg{width:calc(${SIZE}*15/28);height:calc(${SIZE}*15/28)}
:host .ga-l-icon.ga-launcher,:host .ga-l-avatar.ga-launcher{width:${SIZE};height:${SIZE};padding:0;display:grid;border-radius:var(--ga-launcher-radius,50%)}
:host .ga-l-icon .ga-launcher-label,:host .ga-l-avatar .ga-launcher-label{display:none}
:host .ga-l-pill.ga-launcher:not([aria-expanded=true]){width:auto;border-radius:var(--ga-launcher-pill-radius,26px);padding-block:0;padding-inline:16px 20px;display:flex;align-items:center;gap:8px;
font:600 15px/1 ${FONT};letter-spacing:.01em;white-space:nowrap;max-width:calc(100vw - 40px);height:calc(${SIZE} - 4px)}
:host .ga-l-pill .ga-look-icon svg,:host .ga-l-pill .ga-look-img{width:22px;height:22px}
:host .ga-l-pill:not(.ga-pill)[aria-expanded=false]::after,:host .ga-l-capsule:not(.ga-pill)[aria-expanded=false]::after{content:attr(data-ga-name)}
:host .ga-l-pill::after{overflow:hidden;text-overflow:ellipsis}
:host .ga-l-avatar.ga-launcher{border-radius:50%;box-shadow:${RING},${SHADOW}}
:host .ga-l-avatar .ga-look-img,:host .ga-l-capsule .ga-look-img{box-sizing:border-box;width:100%;height:auto;aspect-ratio:1;padding:2px;border:2px solid var(--ga-accent);border-radius:50%;
object-fit:cover;background:var(--ga-bg,#fff)}
:host .ga-l-avatar .ga-look-img.ga-fit,:host .ga-l-capsule .ga-look-img.ga-fit{position:relative;object-fit:contain;border:0;border-radius:0;background:none;box-shadow:none;pointer-events:none;
padding:calc((${SIZE} - var(--ga-fit)*(${SIZE} - 8px))/2)}
:host .ga-l-avatar.ga-l-fit:not([aria-expanded=true]){background:#fff}
:host .ga-l-capsule.ga-l-fit:not([aria-expanded=true])::before{content:"";position:absolute;top:0;${side}:0;width:${SIZE};height:${SIZE};border-radius:50%;background:#fff;box-shadow:${RING},${SHADOW}}
:host([data-ga-scheme=dark]) .ga-l-avatar .ga-look-img:not(.ga-fit),:host([data-ga-scheme=dark]) .ga-l-capsule .ga-look-img:not(.ga-fit){background:var(--ga-surface,#25272c)}
:host .ga-l-capsule.ga-launcher{width:auto;height:${SIZE};max-width:calc(100vw - 40px);padding:0;display:flex;flex-direction:${dir};align-items:center;gap:12px;
background:none;border:0;box-shadow:none;border-radius:calc(${SIZE}/2);color:var(--ga-fg,#16181d);white-space:normal}
:host .ga-l-capsule>.ga-look-img,:host .ga-l-capsule>.ga-look-icon{flex:none;box-sizing:border-box;width:${SIZE};height:${SIZE};border-radius:50%;box-shadow:${SHADOW}}
:host .ga-l-capsule>.ga-look-icon{border:var(--ga-launcher-border,none);background:${ACCENT_BG};color:${ACCENT_FG};box-shadow:${RING},${SHADOW}}
:host .ga-l-capsule .ga-launcher-label,:host .ga-l-capsule:not(.ga-pill)::after{min-width:0;padding:11px 16px;border-radius:var(--ga-launcher-pill-radius,26px);
background:var(--ga-bg,#fff);color:var(--ga-fg,#16181d);box-shadow:${CARD_SHADOW};font:600 15px/1.2 ${FONT};
display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden;overflow-wrap:break-word;text-wrap:balance}
:host([data-ga-scheme=dark]) .ga-l-capsule .ga-launcher-label,:host([data-ga-scheme=dark]) .ga-l-capsule::after{background:var(--ga-surface,#25272c);color:var(--ga-fg,#ececee)}
:host .ga-l-capsule:focus-visible{box-shadow:${HALO}}
:host .ga-l-avatar:focus-visible{box-shadow:${RING},${HALO}}
:host .ga-l-capsule[aria-expanded=true]{width:${SIZE};display:grid;place-items:center;border-radius:50%;background:${ACCENT_BG};color:${ACCENT_FG};box-shadow:${SHADOW}}
:host .ga-launcher-label,:host .ga-l-pill::after,:host .ga-l-capsule::after,.ga-teaser-text,.ga-line{unicode-bidi:plaintext;text-align:start}
.ga-lines{display:grid;align-items:center}
.ga-line{grid-area:1/1;visibility:hidden}
.ga-line.ga-now{visibility:visible;animation:ga-line-in .25s ease-out}
@keyframes ga-line-in{from{opacity:0}to{opacity:1}}
@media (prefers-reduced-motion:reduce){.ga-line.ga-now{animation:none}}
@media (forced-colors:active){:host .ga-l-capsule .ga-launcher-label,:host .ga-l-capsule::after,:host .ga-l-capsule::before{border:1px solid CanvasText}}`;
}

type Theme = PublicWidgetConfig["theme"] & { launcherLabel?: string | null; teaser?: string | null };

/** The sizes besides the default 56 px. */
const SIZES = [64, 72];

const look: LauncherLook = (launcher, options, cfg, api, teaser) => {
  const root = launcher.getRootNode() as ShadowRoot;
  // The language the loader chose (the host's lang), and the theme with its texts, as the loader shows them.
  const lang = (root.host as HTMLElement).lang;
  const t: Theme = { ...cfg.theme, ...((cfg.texts || {}) as Record<string, object>)[lang] };
  const saved = (t.launcherLabel ?? "").trim();
  const label = (options.launcherLabel ?? saved).trim();
  // Absent: as before 1.0.47, a pill when there is a label. A pill with a saved text in this language, or round without
  // one, is what the button is anyway: counted as absent, so a page's own text decides as before, whatever other
  // languages hold (the server leaves them out when every language agrees).
  const style = (t.launcherStyle != (saved ? "pill" : "icon") && t.launcherStyle) || (label ? "pill" : "icon");
  const capsule = style == "avatar-capsule";
  const side = (options.position ?? t.position) == "bottom-left" ? "left" : "right";
  const size = SIZES.includes(t.launcherSize ?? 0) ? `:host([data-m-ai-a]){--ga-launcher-size:${t.launcherSize}px}` : "";
  launcher.classList.add(`ga-l-${capsule ? "capsule" : style}`);
  setStyle(root, "launcher-look", lookCss(side, getComputedStyle(launcher).direction == "rtl", size));
  const known = (ships(lang) ? lang : "en") as Locale;

  const reduce = !!matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  // The hint's mark for this tab, the loader's: "1" once a hint has shown, was closed, or the chat was opened.
  const key = `m-ai-a:teaser:${options.widgetId}`;
  const done = () => {
    try {
      return sessionStorage.getItem(key) == "1";
    } catch {
      return false;
    }
  };
  const remember = () => {
    try {
      sessionStorage.setItem(key, "1");
    } catch {
      /* storage blocked */
    }
  };
  // A hint already shown, closed or followed in this tab: nothing moves any more, nothing comes back by itself.
  let still = done();

  // ------------------------------------------------------------ texts
  // No hint at all while paused (the chat says so once opened: it would invite a question nothing answers), when the
  // page opens the chat at load (data-open: the chat is coming), or when the page's own hint is empty (data-teaser="",
  // that page's opt-out, the rotation included).
  const quiet = !!cfg.paused || options.open || !!options.inline || options.teaser?.trim() === "";
  const greeting = quiet ? "" : (options.teaser ?? t.teaser ?? "").trim().slice(0, 140);
  // The suggested questions in the visitor's language, those the start screen shows (only quotes: those quotes answer).
  // None for a widget for signed-in people only: a signed-out visitor's question stops at the sign-in message.
  const a = cfg.assistant && !quiet && cfg.access != "signed-in" ? localized(cfg, lang).assistant : null;
  const questions = (a?.suggestions || [])
    .map((q, i) => (cfg.answerMode != "quotes" || a!.suggestionsQuotesReady?.[i] === true ? q.trim() : ""))
    .filter(Boolean)
    .slice(0, 6);
  const lines = [greeting, ...questions].filter(Boolean);
  // Lines change only when there are two or more, and never under reduced motion (the greeting only, still).
  const rotate = t.teaserMode == "rotate" && !reduce && lines.length > 1;
  /** The one line of a hint that does not rotate: the greeting, or in `rotate` a question alone (no greeting set). */
  const single = rotate ? "" : t.teaserMode == "rotate" && !reduce ? (lines[0] ?? "") : greeting;
  const hover = t.teaserOnHover === true && !!greeting;
  const delay = Math.max(0, Math.min(120, options.teaserDelay ?? t.teaserDelay ?? 8)) * 1000;

  // ------------------------------------------------------------ pictures
  /**
   * A picture that is not square shows whole inside the round button, on white; a square one fills it. A round picture
   * would cut the corners of the one fitted in it: that one stays square, and the button (beside the text, a disc
   * under it) draws the white circle and the ring. It takes no pointer: the click and hover area stays the circle.
   */
  const fitted = new WeakSet<HTMLImageElement>();
  /** The circle and the ring follow the picture on the button (the still one or the moving one). */
  const frame = () => launcher.classList.toggle("ga-l-fit", !!launcher.querySelector(".ga-look-img.ga-fit"));
  function fit(img: HTMLImageElement) {
    if (fitted.has(img)) return;
    fitted.add(img);
    const go = () => {
      const w = img.naturalWidth;
      const h = img.naturalHeight;
      const m = Math.min(w, h) / Math.max(w, h);
      // Its diagonal on the circle inside the ring.
      if (m < 0.95) img.classList.add("ga-fit"), img.style.setProperty("--ga-fit", (1 / Math.hypot(1, m)).toFixed(3));
      frame();
    };
    if (img.complete) go();
    else img.addEventListener("load", go, { once: true });
  }
  const round = style == "avatar" || capsule;
  const fitAll = () => round && launcher.querySelectorAll<HTMLImageElement>("img.ga-look-img").forEach(fit);
  fitAll();

  // ------------------------------------------------------------ moving image
  const movingUrl = reduce ? null : safeImageUrl(t.iconUrlAnimated, options.apiBase);
  let moving: HTMLImageElement | null = null;
  /** The image at rest the moving one stands in for (the chat UI may draw the button again meanwhile). */
  let rest: Element | null = null;
  const until = Date.now() + MOTION_MS;
  /** The pointer on the button; the focus on it. */
  let hovered = false;
  let focused = false;
  /** The hint on screen: "auto" (by itself, with its close button) or "hover" (pointer or focus); null without one. */
  let shown: "auto" | "hover" | null = null;
  // Open: the chat UI marks the button so (the loader's own state is not shared).
  const canShow = () => launcher.isConnected && !launcher.hidden && launcher.getAttribute("aria-expanded") != "true";

  /**
   * The moving image in place of the still one (iconUrl; none with a built-in icon) while it may move: the first 5
   * seconds, beside a rotating hint, or on hover (a single hint, a question alone too, does not prolong it, as the
   * loader's does not). Each time it comes in it plays from its start: an animation that plays once (as it should,
   * WCAG 2.2.2) would otherwise stay on its last frame.
   */
  function paint() {
    if (!moving) return;
    const on = !still && canShow() && (Date.now() < until || (rotate && shown == "auto") || hovered);
    if (on && !moving.isConnected) {
      rest = launcher.querySelector(".ga-look-img");
      if (rest) {
        moving.width = moving.height = (rest as HTMLImageElement).width || 30;
        rest.replaceWith(moving);
        // From the start again (Chromium restarts it only on a new src; it comes from the cache).
        moving.src = "";
        moving.src = movingUrl!;
      }
    } else if (!on && moving.isConnected) moving.replaceWith(rest!);
    frame();
  }
  if (movingUrl && !still && launcher.querySelector(".ga-look-img")) {
    const img = document.createElement("img");
    img.alt = "";
    img.className = "ga-look-img";
    img.decoding = "async";
    img.referrerPolicy = "no-referrer";
    // Shown only once it has loaded (an empty button meanwhile would flicker); a failure keeps the image at rest.
    img.onload = () => {
      // Loaded once: later loads are its restarts.
      img.onload = img.onerror = null;
      moving = img;
      if (round) fit(img);
      paint();
    };
    img.onerror = () => (img.onload = img.onerror = null);
    img.src = movingUrl;
    setTimeout(paint, MOTION_MS + 50);
  }
  // The chat UI draws the button again (opened, closed, a badge): the picture is fitted again, and the moving image goes
  // back in while it may move.
  if (round || movingUrl)
    new MutationObserver(() => {
      fitAll();
      paint();
    }).observe(launcher, { childList: true });

  // ------------------------------------------------------------ the hint
  /** Its own hint: rotating, with hover, or a question alone; else the loader's. */
  const own = rotate || hover || single != greeting;
  let hint: HTMLDivElement | null = null;
  let body: HTMLButtonElement | null = null;
  let line = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let leave: ReturnType<typeof setTimeout> | undefined;
  /** The pointer on the hint, the focus in it: its line stays (nobody presses a question they have not read). */
  let onHint = false;
  let focusIn = false;
  /** A change of line waits until the hint is let go, and a hover hint has gone. */
  let due = false;
  const held = () => onHint || focusIn || (shown == "hover" && (hovered || focused));

  function hide() {
    clearTimeout(leave);
    hint?.remove();
    hint = body = null;
    shown = null;
    onHint = focusIn = false;
    paint();
    if (!still) resume();
  }
  /** Ends the hint for this tab: its close button, Esc in the widget, a press on it, or the chat opened. */
  function end() {
    clearTimeout(timer);
    still = true;
    remember();
    hide();
  }
  /**
   * Shows line `at` of `lines` in the hint, made when there is none (or one of the other kind is there). A rotating hint
   * holds all its lines, one at a time, so its box is the longest line's from the first: only the text changes.
   */
  function show(at: number, kind: "auto" | "hover", status = false) {
    if (!canShow()) return;
    clearTimeout(leave);
    if (hint && shown != kind) hint.remove(), (hint = null);
    if (!hint) {
      hint = document.createElement("div");
      hint.className = "ga-teaser";
      // Today's single hint is a status message; a rotating one is never read out line by line.
      if (status) hint.setAttribute("role", "status");
      body = document.createElement("button");
      body.type = "button";
      body.className = "ga-teaser-text";
      const box = document.createElement("span");
      box.className = "ga-lines";
      for (const text of kind == "auto" && rotate ? lines : [lines[at]!]) {
        const span = document.createElement("span");
        span.className = "ga-line";
        span.textContent = text;
        box.append(span);
      }
      body.append(box);
      // The greeting opens the chat; a question is asked, through the API a site's own button uses. The hint goes at
      // once (the chat's code may still be on its way) and, followed, does not come back in this tab.
      body.addEventListener("click", () => {
        const question = line > 0 || !greeting ? lines[line]! : "";
        end();
        if (question) api.ask(question);
        else api.open();
      });
      // What a press on a question does, read as its description (the greeting only opens the chat).
      const ask = document.createElement("span");
      ask.id = "ga-ask";
      ask.hidden = true;
      ask.textContent = ASK_TEXTS[known];
      const close = document.createElement("button");
      close.type = "button";
      close.className = "ga-teaser-close";
      close.textContent = "×";
      close.setAttribute("aria-label", LAUNCHER_TEXTS[known][1]);
      close.addEventListener("click", end);
      hint.append(body, close, ask);
      hint.addEventListener("pointerenter", () => {
        onHint = true;
        clearTimeout(leave);
      });
      hint.addEventListener("pointerleave", () => {
        onHint = false;
        away();
      });
      hint.addEventListener("focusin", () => (focusIn = true));
      hint.addEventListener("focusout", (e) => {
        const to = e.relatedTarget as Node | null;
        if (hint?.contains(to)) return;
        focusIn = false;
        if (to === launcher) resume();
        else away();
      });
      launcher.after(hint);
    }
    line = at;
    const spans = body!.querySelectorAll(".ga-line");
    spans.forEach((s, i) => s.classList.toggle("ga-now", spans.length == 1 || i == at));
    if (line > 0 || !greeting) body!.setAttribute("aria-describedby", "ga-ask");
    else body!.removeAttribute("aria-describedby");
    shown = kind;
    paint();
  }
  /** The pointer or the focus left the button or the hint: a hover hint goes a second after both have left. */
  function away() {
    paint();
    if (shown == "hover" && !held()) clearTimeout(leave), (leave = setTimeout(hide, LEAVE_MS));
    resume();
  }

  // Rotation: each line LINE_MS, then PAUSE_MS without, ROUNDS rounds at most; `once`: the greeting, as the loader's.
  let rounds = 0;
  let next = 0;
  function step() {
    if (still || !canShow()) return;
    // Held: no new line, no end of the round, until the hint is let go and a hover hint has gone.
    if (held()) return void (due = true);
    if (next < lines.length) {
      show(next, "auto");
      // It has shown: later pages of the tab do not rotate again.
      remember();
      next++;
      timer = setTimeout(step, LINE_MS);
    } else {
      next = 0;
      hide();
      if (++rounds < ROUNDS) timer = setTimeout(step, PAUSE_MS);
    }
  }
  /** Let go: the line shown gets its full time again before the next one. */
  function resume() {
    if (!due || held()) return;
    due = false;
    timer = setTimeout(step, LINE_MS);
  }
  if (!own) quiet || teaser();
  else if (!still)
    timer = setTimeout(() => {
      if (rotate) return step();
      if (!single || done() || !canShow()) return;
      show(0, "auto", true);
      // Shown once per tab, as the loader's.
      remember();
    }, delay);

  // The focus given back to the button: by the chat closed from the keyboard (app.ts close(), right after its event),
  // and by a hint closed from the keyboard with the focus in it (its ×, Esc), which would drop it to the page. The
  // visitor is leaving, not asking for the greeting.
  let back = false;
  const give = () => {
    back = true;
    launcher.focus();
    back = false;
  };
  // A hint's × (the loader's too) pressed without a pointer (Enter, Space, a screen reader) with the focus in the hint:
  // seen before the × removes the hint, the focus given after. A click leaves the focus as it was.
  let x = false;
  root.addEventListener(
    "click",
    (e) =>
      (x =
        !(e as MouseEvent).detail &&
        !!(e.target as Element).closest?.(".ga-teaser-close") &&
        !!(root.activeElement as Element | null)?.closest(".ga-teaser")),
    true,
  );
  root.addEventListener("click", () => x && give());

  // The pointer on the button plays the moving image (the visitor's own action) and, with hover, shows the greeting;
  // so does keyboard focus. A touch is a tap, not a hover: it opens the chat.
  if (movingUrl || hover) {
    launcher.addEventListener("pointerenter", (e) => {
      if (e.pointerType == "touch") return;
      hovered = true;
      if (hover && !shown) show(0, "hover");
      else clearTimeout(leave);
      paint();
    });
    launcher.addEventListener("pointerleave", (e) => {
      if (e.pointerType == "touch") return;
      hovered = false;
      away();
    });
  }
  if (hover) {
    api.on("close", () => {
      back = true;
      queueMicrotask(() => (back = false));
    });
    launcher.addEventListener("focus", () => {
      focused = true;
      let keyboard = true;
      try {
        keyboard = launcher.matches(":focus-visible");
      } catch {
        /* a browser without :focus-visible */
      }
      if (keyboard && !back && !shown) show(0, "hover");
      else clearTimeout(leave);
    });
    launcher.addEventListener("blur", (e) => {
      focused = false;
      if (!hint?.contains(e.relatedTarget as Node | null)) away();
    });
  }
  // Esc: a hover hint goes wherever the focus is; in the widget, Esc closes whatever hint shows (as its ×), the loader's
  // single hint too, and the focus in the hint goes to the button.
  document.addEventListener(
    "keydown",
    (e) => {
      if (e.key != "Escape") return;
      const inside = e.composedPath().includes(root.host);
      if (!own) {
        // The loader's hint: as its × pressed from the keyboard.
        if (inside) root.querySelector<HTMLElement>(".ga-teaser-close")?.click();
        return;
      }
      if (!shown) return;
      if (inside) {
        const from = focusIn;
        end();
        if (from) give();
      } else if (shown == "hover") hide();
    },
    true,
  );
  api.on("open", () => {
    clearTimeout(timer);
    still = true;
    hide();
  });
};
window.__mAiALook = look;
