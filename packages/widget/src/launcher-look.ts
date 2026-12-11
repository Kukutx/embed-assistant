/**
 * The button styles and moving hints of 1.0.47 (theme launcherStyle, launcherSize, teaserMode, teaserOnHover,
 * iconUrlAnimated): a file of its own, which the loader fetches only for a widget that uses one of them, so the
 * default button weighs what it weighed before. It restyles the button the loader and the chat UI draw (classes and
 * rules only), and shows the hint itself, except a hint shown once without hover: the loader's, as before.
 *
 * Motion ends by itself or by one control (WCAG 2.2.2): the moving image plays for 5 seconds after the button shows,
 * and longer only beside a rotating hint (it has its close button), or on hover; the hint rotates 3 rounds at most, and its line
 * stays while the pointer is on it or the focus in it; its close button, a press on it or opening the chat ends both
 * for the rest of the browser tab. Under reduced motion nothing moves. What shows on hover also shows on keyboard focus
 * (not when the chat gives the focus back), stays while the pointer is on it and goes with Esc (WCAG 1.4.13). A paused
 * widget shows no hint; one for signed-in people only shows the greeting alone.
 */
import type { PublicWidgetConfig } from "@m-ai-a/protocol";
import type { Locale } from "./i18n/index.js";
import { LAUNCHER_TEXTS, ships } from "./i18n/launcher.js";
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
// The ring of a picture button, inside its size (an image draws it as its own border and padding): the button keeps
// the page's offsets, and the focus ring outside it stays distinct from it. The halo is the loader's focus ring.
const RING = "inset 0 0 0 2px var(--ga-accent),inset 0 0 0 4px var(--ga-bg,#fff)";
const HALO = "0 0 0 2px var(--ga-focus-halo,#fff),0 0 0 7px var(--ga-focus-halo,#fff)";
// The capsule's hint, beside the button: centred on it while it is shorter, its bottom on the button's when taller, so
// a long line grows upwards and stays on the screen.
const SHIFT = "min(50%,var(--ga-launcher-size,56px)/2)";

/** The rules of the styles (`size`: the rule of a size besides 56 px); the button keeps the loader's rules, these win by specificity (`:host` first). */
function lookCss(side: string, size: string): string {
  const dir = side == "left" ? "row" : "row-reverse";
  const from = side == "left" ? "-8px" : "8px";
  return /* css */ `${size}
:host .ga-launcher.ga-pill{height:calc(var(--ga-launcher-size,56px) - 4px)}
:host .ga-l-icon .ga-look-icon svg,:host .ga-l-icon .ga-look-img,:host .ga-l-avatar .ga-look-icon svg,:host .ga-l-capsule .ga-look-icon svg{width:calc(var(--ga-launcher-size,56px)*.54);height:calc(var(--ga-launcher-size,56px)*.54)}
:host .ga-l-icon.ga-launcher,:host .ga-l-avatar.ga-launcher{width:var(--ga-launcher-size,56px);height:var(--ga-launcher-size,56px);padding:0;display:grid;border-radius:var(--ga-launcher-radius,50%)}
:host .ga-l-icon .ga-launcher-label,:host .ga-l-avatar .ga-launcher-label{display:none}
:host .ga-l-pill.ga-launcher{width:auto;border-radius:var(--ga-launcher-pill-radius,26px);padding-block:0;padding-inline:16px 20px;display:flex;align-items:center;gap:8px;
font:600 15px/1 ${FONT};letter-spacing:.01em;white-space:nowrap;max-width:calc(100vw - 40px);height:calc(var(--ga-launcher-size,56px) - 4px)}
:host .ga-l-pill .ga-look-icon svg,:host .ga-l-pill .ga-look-img{width:22px;height:22px}
:host .ga-l-pill:not(.ga-pill)[aria-expanded=false]::after,:host .ga-l-capsule:not(.ga-pill)[aria-expanded=false]::after{content:attr(data-ga-name)}
:host .ga-l-pill::after,:host .ga-l-capsule::after{overflow:hidden;text-overflow:ellipsis}
:host .ga-l-avatar.ga-launcher{border-radius:50%;box-shadow:${RING},${SHADOW}}
:host .ga-l-avatar .ga-look-img,:host .ga-l-capsule .ga-look-img{box-sizing:border-box;width:100%;height:100%;padding:2px;border:2px solid var(--ga-accent);border-radius:50%;
object-fit:cover;background:var(--ga-bg,#fff)}
:host([data-ga-scheme=dark]) .ga-l-avatar .ga-look-img,:host([data-ga-scheme=dark]) .ga-l-capsule .ga-look-img{background:var(--ga-surface,#25272c)}
:host .ga-l-capsule.ga-launcher{width:auto;height:var(--ga-launcher-size,56px);max-width:calc(100vw - 40px);padding:0;display:flex;flex-direction:${dir};align-items:center;gap:12px;
background:none;border:0;box-shadow:none;border-radius:calc(var(--ga-launcher-size,56px)/2);color:var(--ga-fg,#16181d)}
:host .ga-l-capsule>.ga-look-img,:host .ga-l-capsule>.ga-look-icon{flex:none;box-sizing:border-box;width:var(--ga-launcher-size,56px);height:var(--ga-launcher-size,56px);border-radius:50%;box-shadow:${SHADOW}}
:host .ga-l-capsule>.ga-look-icon{border:var(--ga-launcher-border,none);background:${ACCENT_BG};color:${ACCENT_FG};box-shadow:${RING},${SHADOW}}
:host .ga-l-capsule .ga-launcher-label,:host .ga-l-capsule:not(.ga-pill)::after{min-width:0;padding:11px 16px;border-radius:var(--ga-launcher-pill-radius,26px);
background:var(--ga-bg,#fff);color:var(--ga-fg,#16181d);box-shadow:${CARD_SHADOW};font:600 15px/1.2 ${FONT};white-space:nowrap}
:host([data-ga-scheme=dark]) .ga-l-capsule .ga-launcher-label,:host([data-ga-scheme=dark]) .ga-l-capsule::after{background:var(--ga-surface,#25272c);color:var(--ga-fg,#ececee)}
:host .ga-l-capsule.ga-hint-on .ga-launcher-label,:host .ga-l-capsule.ga-hint-on::after{display:none}
:host .ga-l-capsule:focus-visible{box-shadow:${HALO}}
:host .ga-l-avatar:focus-visible{box-shadow:${RING},${HALO}}
:host .ga-l-capsule[aria-expanded=true]{width:var(--ga-launcher-size,56px);display:grid;place-items:center;border-radius:50%;background:${ACCENT_BG};color:${ACCENT_FG};box-shadow:${SHADOW}}
:host .ga-l-capsule~.ga-teaser{${side}:calc(var(--ga-offset-x,20px) + var(--ga-launcher-size,56px) + 12px);bottom:calc(var(--ga-offset-y,20px) + var(--ga-launcher-size,56px)/2);
transform:translateY(${SHIFT});align-items:center;border-inline-start:0;border-radius:var(--ga-launcher-pill-radius,26px);padding-inline:16px 6px;
max-width:min(300px,calc(100vw - 52px - var(--ga-offset-x,20px) - var(--ga-launcher-size,56px)));animation:ga-capsule-in .2s ease-out}
.ga-line{display:block;animation:ga-line-in .25s ease-out}
@keyframes ga-capsule-in{from{opacity:0;transform:translate(${from},${SHIFT})}to{opacity:1;transform:translateY(${SHIFT})}}
@keyframes ga-line-in{from{opacity:0}to{opacity:1}}
@media (prefers-reduced-motion:reduce){:host .ga-l-capsule~.ga-teaser,.ga-line{animation:none}}
@media (forced-colors:active){:host .ga-l-capsule .ga-launcher-label,:host .ga-l-capsule::after{border:1px solid CanvasText}}`;
}

type Theme = PublicWidgetConfig["theme"] & { launcherLabel?: string | null; teaser?: string | null };

/** The sizes besides the default 56 px. */
const SIZES = [64, 72];

const look: LauncherLook = (launcher, options, cfg, api, teaser) => {
  const root = launcher.getRootNode() as ShadowRoot;
  // The language the loader chose (the host's lang), and the theme with its texts, as the loader shows them.
  const lang = (root.host as HTMLElement).lang;
  const t: Theme = { ...cfg.theme, ...((cfg.texts || {}) as Record<string, object>)[lang] };
  const label = (options.launcherLabel ?? t.launcherLabel ?? "").trim();
  // Absent: as before 1.0.47, a pill when there is a label.
  const style = t.launcherStyle ?? (label ? "pill" : "icon");
  const side = (options.position ?? t.position) == "bottom-left" ? "left" : "right";
  const size = SIZES.includes(t.launcherSize ?? 0) ? `:host([data-m-ai-a]){--ga-launcher-size:${t.launcherSize}px}` : "";
  launcher.classList.add(`ga-l-${style == "avatar-capsule" ? "capsule" : style}`);
  setStyle(root, "launcher-look", lookCss(side, size));

  const reduce = !!matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  // The hint's mark for this tab, the loader's: "1" once it was shown (once), closed, or the chat opened.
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
  // Closed or opened in this tab: nothing moves any more, nothing comes back by itself.
  let still = done();

  // ------------------------------------------------------------ texts
  // Paused (the chat says so once opened): no hint at all, it would invite a question nothing answers.
  const paused = !!cfg.paused;
  const greeting = paused ? "" : (options.teaser ?? t.teaser ?? "").trim().slice(0, 140);
  // The suggested questions in the visitor's language, those the start screen shows (only quotes: those quotes answer).
  // None for a widget for signed-in people only: a signed-out visitor's question stops at the sign-in message.
  const a = cfg.assistant && !paused && cfg.access != "signed-in" ? localized(cfg, lang).assistant : null;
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

  // ------------------------------------------------------------ moving image
  const movingUrl = reduce ? null : safeImageUrl(t.iconUrlAnimated, options.apiBase);
  let moving: HTMLImageElement | null = null;
  /** The image at rest the moving one stands in for (the chat UI may draw the button again meanwhile). */
  let rest: Element | null = null;
  const until = Date.now() + MOTION_MS;
  let hovered = false;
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
      paint();
    };
    img.onerror = () => (img.onload = img.onerror = null);
    img.src = movingUrl;
    setTimeout(paint, MOTION_MS + 50);
    // The chat UI draws the button again (opened, closed, a badge): the moving image goes back in while it may move.
    new MutationObserver(paint).observe(launcher, { childList: true });
  }

  // ------------------------------------------------------------ the hint
  /** Its own hint: rotating, with hover, or a question alone; else the loader's (the greeting once, as without these styles). */
  const own = rotate || hover || single != greeting;
  let hint: HTMLDivElement | null = null;
  let body: HTMLButtonElement | null = null;
  let line = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let leave: ReturnType<typeof setTimeout> | undefined;
  /** The pointer on the hint, the focus in it: its line stays (nobody presses a question they have not read). */
  let onHint = false;
  let focusIn = false;
  /** A change of line waits for them to leave. */
  let due = false;

  function hide() {
    clearTimeout(leave);
    hint?.remove();
    hint = body = null;
    shown = null;
    onHint = focusIn = false;
    launcher.classList.remove("ga-hint-on");
    paint();
  }
  /** Ends the hint for this tab: its close button, Esc in the widget, a press on it, or the chat opened. */
  function end() {
    clearTimeout(timer);
    still = true;
    remember();
    hide();
  }
  /** Shows `text` (line `at` of `lines`) in the hint, made when there is none. */
  function show(text: string, at: number, kind: "auto" | "hover", status = false) {
    if (!canShow()) return;
    clearTimeout(leave);
    if (!hint) {
      hint = document.createElement("div");
      hint.className = "ga-teaser";
      // Today's single hint is a status message; a rotating one is never read out line by line.
      if (status) hint.setAttribute("role", "status");
      body = document.createElement("button");
      body.type = "button";
      body.className = "ga-teaser-text";
      // The greeting opens the chat; a question is asked, through the API a site's own button uses. The hint goes at
      // once (the chat's code may still be on its way) and, followed, does not come back in this tab.
      body.addEventListener("click", () => {
        const question = line > 0 || !greeting ? lines[line]! : "";
        end();
        if (question) api.ask(question);
        else api.open();
      });
      const close = document.createElement("button");
      close.type = "button";
      close.className = "ga-teaser-close";
      close.textContent = "×";
      close.setAttribute("aria-label", LAUNCHER_TEXTS[(ships(lang) ? lang : "en") as Locale][1]);
      close.addEventListener("click", end);
      hint.append(body, close);
      hint.addEventListener("pointerenter", () => {
        onHint = true;
        clearTimeout(leave);
      });
      hint.addEventListener("pointerleave", () => {
        onHint = false;
        away();
        resume();
      });
      hint.addEventListener("focusin", () => (focusIn = true));
      hint.addEventListener("focusout", (e) => {
        if (!hint?.contains(e.relatedTarget as Node | null)) {
          focusIn = false;
          resume();
        }
        blur(e);
      });
      launcher.after(hint);
    }
    line = at;
    const span = document.createElement("span");
    span.className = "ga-line";
    span.textContent = text;
    body!.replaceChildren(span);
    shown = kind;
    launcher.classList.add("ga-hint-on");
    paint();
  }
  /** The pointer or the focus left the button and the hint: a hover hint goes a second later. */
  function away() {
    hovered = false;
    paint();
    if (shown == "hover") leave = setTimeout(hide, LEAVE_MS);
  }
  function blur(e: FocusEvent) {
    const to = e.relatedTarget as Node | null;
    if (!to || (to !== launcher && !hint?.contains(to))) away();
  }

  // Rotation: each line LINE_MS, then PAUSE_MS without, ROUNDS rounds at most; `once`: the greeting, as the loader's.
  let round = 0;
  let next = 0;
  function step() {
    if (still || done() || !canShow()) return;
    // Held: no new line, no end of the round, until the pointer and the focus have left the hint.
    if (onHint || focusIn) return void (due = true);
    if (next < lines.length) {
      show(lines[next]!, next, "auto");
      next++;
      timer = setTimeout(step, LINE_MS);
    } else {
      next = 0;
      hide();
      if (++round < ROUNDS) timer = setTimeout(step, PAUSE_MS);
    }
  }
  /** Released: the line shown gets its full time again before the next one. */
  function resume() {
    if (!due || onHint || focusIn) return;
    due = false;
    timer = setTimeout(step, LINE_MS);
  }
  if (!own) teaser();
  else if (!still)
    timer = setTimeout(() => {
      if (rotate) return step();
      if (!single || done() || !canShow()) return;
      show(single, lines.indexOf(single), "auto", true);
      // Shown once per tab, as the loader's.
      remember();
    }, delay);

  // The pointer on the button plays the moving image (the visitor's own action) and, with hover, shows the greeting;
  // so does keyboard focus. A touch is a tap, not a hover: it opens the chat.
  if (movingUrl || hover) {
    launcher.addEventListener("pointerenter", (e) => {
      if (e.pointerType == "touch") return;
      hovered = true;
      if (hover && !shown) show(greeting, 0, "hover");
      else clearTimeout(leave);
      paint();
    });
    launcher.addEventListener("pointerleave", (e) => e.pointerType != "touch" && away());
  }
  if (hover) {
    // The chat closed from the keyboard gives the focus back to the button (app.ts close(), right after its event):
    // the visitor is leaving the chat, not asking for the greeting.
    let back = false;
    api.on("close", () => {
      back = true;
      queueMicrotask(() => (back = false));
    });
    launcher.addEventListener("focus", () => {
      let keyboard = true;
      try {
        keyboard = launcher.matches(":focus-visible");
      } catch {
        /* a browser without :focus-visible */
      }
      if (keyboard && !back && !shown) show(greeting, 0, "hover");
    });
    launcher.addEventListener("blur", blur);
  }
  // Esc: a hover hint goes wherever the focus is; in the widget, Esc closes whatever hint shows (as its button).
  if (own)
    document.addEventListener(
      "keydown",
      (e) => {
        if (e.key != "Escape" || !shown) return;
        if (e.composedPath().includes(root.host)) end();
        else if (shown == "hover") hide();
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
