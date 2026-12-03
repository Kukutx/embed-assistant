// Applies the console theme picked in the menu before the page paints (no flash of the other theme).
try {
  const theme = localStorage.getItem("embed-assistant-admin-theme");
  if (theme === "light" || theme === "dark") document.documentElement.dataset.theme = theme;
} catch {}
// Applies the last brand (accent colours, tab icon, name) before the page paints; lib/brand.js keeps it.
// Loaded after admin.css, so the brand's colours come later and win.
try {
  const cache = JSON.parse(localStorage.getItem("embed-assistant-admin-brand") || "{}");
  const entry = (sessionStorage.getItem("embed-assistant-admin-key") && cache.console) || cache.signin;
  if (entry && typeof entry.css === "string" && entry.css) {
    const style = document.createElement("style");
    style.id = "brand-style";
    style.textContent = entry.css;
    document.head.append(style);
  }
  const brand = (entry && entry.brand) || {};
  const link = document.querySelector("link[rel=icon]");
  if (link && typeof brand.logo === "string" && /^data:image\/(png|jpeg|webp);base64,/.test(brand.logo)) {
    link.href = brand.logo;
    link.type = brand.logo.slice(5, brand.logo.indexOf(";"));
  } else if (link && typeof brand.logo === "string" && /^\/(?!\/)[\w\-./?=&%~]*$/.test(brand.logo)) {
    // The sign-in page's logo address.
    link.href = brand.logo;
    link.removeAttribute("type");
  }
  if (typeof brand.name === "string" && brand.name) document.title = brand.name;
} catch {}
