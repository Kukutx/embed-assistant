// Applies the console theme picked in the menu before the page paints (no flash of the other theme).
try {
  const theme = localStorage.getItem("embed-assistant-admin-theme");
  if (theme === "light" || theme === "dark") document.documentElement.dataset.theme = theme;
} catch {}
