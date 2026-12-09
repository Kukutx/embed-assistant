/** The paused screen: the widget is paused by its administrators (1.0.45). */
import { I, h } from "../dom.js";
import type { Env } from "../state.js";
import { linkList, noticeCard } from "./home.js";

/**
 * A fixed text, the widget's notice and its links (where visitors can still get help). No input, no tabs:
 * nothing can be asked while it lasts. `under`: the same under an answer the pause stopped, in the conversation.
 */
export function pausedScreen(env: Env, under?: boolean): HTMLElement {
  // Focusable from code: focus lands here when the screen replaces what had it.
  const text = h("p", { class: "ga-signin-text", text: env.t.paused, ...(under ? {} : { id: "ga-paused-text", tabindex: "-1" }) });
  const head = h("div", { class: "ga-signin" }, h("span", { class: "ga-signin-icon", html: I.pause }), text);
  const notice = noticeCard(env);
  const links = linkList(env);
  // Nothing else to show: the text in the middle, as the sign-in screen.
  if (!notice && !links && !under) return head;
  head.classList.add("ga-paused-head");
  const title = env.cfg?.theme?.linksTitle?.trim() || env.t.servicesTitle;
  return h(
    "div",
    { class: under ? "ga-paused-under" : "ga-welcome ga-paused" },
    head,
    notice,
    links && h("div", { class: "ga-section" }, h("h3", { class: "ga-section-title", text: title }), links),
  );
}
