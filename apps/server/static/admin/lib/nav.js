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

let pollTimer = null;

/** Runs `fn` after `ms` to refresh the current page; opening any page cancels it. */
export function refreshLater(fn, ms) {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(fn, ms);
}

export function cancelRefresh() {
  clearTimeout(pollTimer);
  pollTimer = null;
}
