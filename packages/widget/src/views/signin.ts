/** The sign-in screen: the assistant is for signed-in users only and the page identifies nobody. */
import { I, h } from "../dom.js";
import { webUrl } from "../links.js";
import type { Env } from "../state.js";

/** The text to read, from the settings or the widget's own. */
export const signInText = (env: Env): string => env.cfg?.signInMessage?.trim() || env.t.signInRequired;

/** The message and, when the site has a sign-in page, a button to it. No input: nothing can be asked yet. */
export function signInScreen(env: Env): HTMLElement {
  // Focusable from code: focus lands here when the screen replaces what had it.
  const text = h("p", { class: "ga-signin-text", id: "ga-signin-text", tabindex: "-1", text: signInText(env) });
  const box = h("div", { class: "ga-signin" }, h("span", { class: "ga-signin-icon", html: I.person }), text);
  const url = webUrl(env.cfg?.signInUrl);
  // Signing in is part of the site's own flow: the page opens in this tab, wherever it is.
  if (url) box.appendChild(h("a", { class: "ga-btn ga-btn-primary ga-signin-btn", href: url, "aria-describedby": "ga-signin-text", text: env.t.signIn }));
  return box;
}
