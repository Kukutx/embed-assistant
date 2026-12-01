// Navigation hooks shared by every page. The shell (admin.js) registers itself at start-up, so pages
// and helpers can redraw or refresh the console without importing the shell.
const shell = { route: async () => {}, render: () => {} };

export function registerShell(hooks) {
  Object.assign(shell, hooks);
}

/** Shows the page named in the URL again; pages call it to refresh themselves after a change. */
export const route = () => shell.route();

/** Redraws the whole console: the sign-in page when signed out, otherwise the shell and the current page. */
export const render = (error) => shell.render(error);

const timers = new Set();

/**
 * Runs `fn` after `ms` to refresh the current page; opening any page cancels it. Each call has its
 * own timer, so a page still loading after the user moved on cannot cancel the new page's refresh.
 * While a dialog is open the refresh waits, so a form or a confirmation never outlives its page.
 */
export function refreshLater(fn, ms) {
  const timer = setTimeout(() => {
    timers.delete(timer);
    if (document.querySelector("dialog[open]")) refreshLater(fn, ms);
    else fn();
  }, ms);
  timers.add(timer);
}

export function cancelRefresh() {
  for (const timer of timers) clearTimeout(timer);
  timers.clear();
}
