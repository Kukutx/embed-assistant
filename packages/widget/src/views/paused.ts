/** The paused screen: the widget is paused by its administrators (1.0.44). */
import { I, h } from "../dom.js";
import type { Env } from "../state.js";
import { linkList, noticeCard } from "./home.js";

/**
 * A fixed text, the widget's notice and its links (where visitors can still get help). No input, no tabs:
 * nothing can be asked while it lasts.
 */
export function pausedScreen(env: Env): HTMLElement {
  // Focusable from code: focus lands here when the screen replaces what had it.
  const text = h("p", { class: "ea-signin-text", id: "ea-paused-text", tabindex: "-1", text: env.t.paused });
  const head = h("div", { class: "ea-signin" }, h("span", { class: "ea-signin-icon", html: I.pause }), text);
  const notice = noticeCard(env);
  const links = linkList(env);
  // Nothing else to show: the text in the middle, as the sign-in screen.
  if (!notice && !links) return head;
  head.classList.add("ea-paused-head");
  const title = env.cfg?.theme?.linksTitle?.trim() || env.t.servicesTitle;
  return h(
    "div",
    { class: "ea-welcome ea-paused" },
    head,
    notice,
    links && h("div", { class: "ea-section" }, h("h3", { class: "ea-section-title", text: title }), links),
  );
}
