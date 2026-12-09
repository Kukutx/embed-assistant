// Alias until 1.0.48: the console's keys kept under its old name (sign-in, language, theme, brand, inbox state) move
// to the new one, once, before anything reads them. A value under the new name wins; the old key is deleted.
for (const kind of ["localStorage", "sessionStorage"]) {
  try {
    const s = window[kind];
    const old = [];
    for (let i = 0; i < s.length; i++) if (s.key(i)?.startsWith("embed-assistant-admin-")) old.push(s.key(i)); // alias until 1.0.48
    for (const k of old) {
      const now = `m-ai-a-admin-${k.slice("embed-assistant-admin-".length)}`; // alias until 1.0.48
      if (s.getItem(now) === null) s.setItem(now, s.getItem(k));
      s.removeItem(k);
    }
  } catch {}
}
// Applies the console theme picked in the menu before the page paints (no flash of the other theme).
try {
  const theme = localStorage.getItem("m-ai-a-admin-theme");
  if (theme === "light" || theme === "dark") document.documentElement.dataset.theme = theme;
} catch {}
// Applies the last brand (accent colours, tab icon, name) before the page paints; lib/brand.js keeps it.
// Loaded after admin.css, so the brand's colours come later and win.
try {
  const cache = JSON.parse(localStorage.getItem("m-ai-a-admin-brand") || "{}");
  const entry = (sessionStorage.getItem("m-ai-a-admin-key") && cache.console) || cache.signin;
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
