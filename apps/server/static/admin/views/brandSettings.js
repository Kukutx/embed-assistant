// ------------------------------------------------------------------ settings: console look (brand)
import { accentContrast, accentTokens, darkTheme, LOGO_MAX_BYTES, LOGO_TYPES, PRODUCT_NAME, rememberBrand } from "../lib/brand.js";
import { LANG, tx } from "../lib/i18n.js";
import { route } from "../lib/nav.js";
import { api, brand, busy, busySubmit, confirmAction, errorNotice, field, fmtNumber, guardUnsaved, h, notice, setBrand, supportLine } from "../lib/ui.js";

const DEFAULT_ACCENT = "#2563eb";
const ratio = (n) => new Intl.NumberFormat(LANG, { maximumFractionDigits: 1 }).format(n);

/** "#abc", "abc" or "#aabbcc" → "#aabbcc"; anything else → null. */
function parseHex(value) {
  let v = value.trim().toLowerCase();
  if (!v.startsWith("#")) v = `#${v}`;
  if (/^#[0-9a-f]{3}$/.test(v)) v = `#${[...v.slice(1)].map((c) => c + c).join("")}`;
  return /^#[0-9a-f]{6}$/.test(v) ? v : null;
}

/** After a change, the sign-in page's cached brand is refreshed too, so it does not show the old one first. */
function refreshSignInCache() {
  fetch("/auth/brand", { cache: "no-cache" })
    .then((r) => (r.ok ? r.json() : null))
    .then((b) => b && rememberBrand(b, "signin"))
    .catch(() => {});
}

/** A button's change counts as unsaved, like typing (see guardUnsaved). */
const changed = (e) => e.currentTarget.dispatchEvent(new Event("change", { bubbles: true }));

export function brandCard(saved) {
  let logo = saved.logo;
  let logoChanged = false;
  let accent = saved.accentColor;
  // Named by their place in the API's body, so a refused save marks the field at fault.
  const name = h("input", { name: "brand.name", value: saved.name ?? "", maxlength: 60, placeholder: PRODUCT_NAME });
  const subtitle = h("input", { name: "brand.subtitle", value: saved.subtitle ?? "", maxlength: 60, placeholder: tx("Admin console") });
  const contact = h("input", { name: "brand.supportContact", value: saved.supportContact ?? "", maxlength: 120, placeholder: tx("e.g. IT help desk, ext. 1234") });
  const msg = h("div");

  // Logo: a hidden file input behind a button, a preview and Remove.
  const logoMsg = h("div");
  const logoBox = h("span", { class: "logo-box" });
  const file = h("input", { type: "file", accept: LOGO_TYPES.join(","), hidden: true });
  const choose = h("button", { class: "btn", type: "button", text: tx("Choose an image…"), onclick: () => file.click() });
  const removeLogo = h("button", { class: "btn", type: "button", text: tx("Remove logo"), onclick: (e) => { logo = null; logoChanged = true; update(); changed(e); choose.focus(); } });
  file.addEventListener("change", () => {
    const f = file.files?.[0];
    file.value = "";
    if (!f) return;
    if (!LOGO_TYPES.includes(f.type)) return logoMsg.replaceChildren(notice(tx("Choose a PNG, JPEG or WebP image. SVG files are not accepted."), true));
    if (f.size > LOGO_MAX_BYTES) return logoMsg.replaceChildren(notice(tx("The image is {0} KB; the limit is {1} KB. Save it smaller and try again.", fmtNumber(Math.ceil(f.size / 1024)), fmtNumber(LOGO_MAX_BYTES / 1024)), true));
    const reader = new FileReader();
    reader.onload = () => {
      logo = String(reader.result);
      logoChanged = true;
      logoMsg.replaceChildren();
      update();
    };
    reader.onerror = () => logoMsg.replaceChildren(notice(tx("The image could not be read."), true));
    reader.readAsDataURL(f);
  });

  // Accent colour: a picker and the same colour as text, kept in step.
  const picker = h("input", { type: "color", value: accent ?? DEFAULT_ACCENT, "aria-label": tx("Pick a color") });
  const code = h("input", { name: "brand.accentColor", value: accent ?? "", maxlength: 7, placeholder: DEFAULT_ACCENT, spellcheck: "false", "aria-label": tx("Color code"), class: "mono color-code" });
  const resetAccent = h("button", { class: "btn", type: "button", text: tx("Default"), onclick: (e) => { accent = null; code.value = ""; picker.value = DEFAULT_ACCENT; update(); changed(e); } });
  picker.addEventListener("input", () => { accent = picker.value; code.value = accent; update(); });
  code.addEventListener("input", () => {
    const hex = code.value.trim() ? parseHex(code.value) : null;
    if (hex || !code.value.trim()) {
      accent = hex;
      picker.value = hex ?? DEFAULT_ACCENT;
    }
    update();
  });
  const pageWarn = h("p", { class: "notice warn small", id: "brand-accent-page" });
  const textWarn = h("p", { class: "notice warn small", id: "brand-accent-text" });

  // A picture of the console only: nothing in it can be focused or used (the support link would be).
  const preview = h("div", { class: "brand-preview", "aria-hidden": "true", inert: true });
  const draft = () => ({
    name: name.value.trim() || null,
    subtitle: subtitle.value.trim() || null,
    logo,
    accentColor: accent,
    supportContact: contact.value.trim() || null,
  });

  function update() {
    const d = draft();
    logoBox.replaceChildren(d.logo ? h("img", { src: d.logo, alt: tx("Current logo") }) : h("span", { class: "muted small", text: tx("Built-in icon") }));
    removeLogo.hidden = !d.logo;
    // Warnings for the light theme; the dark theme picks a readable shade by itself.
    const c = d.accentColor ? accentContrast(d.accentColor) : null;
    pageWarn.hidden = !c || c.page >= 4.5;
    textWarn.hidden = !c || c.text >= 4.5;
    if (c) {
      pageWarn.textContent = tx("On the light theme this color has a contrast of {0}:1 with the page; links and highlights need at least 4.5:1 to be easy to read. A darker shade works better.", ratio(c.page));
      textWarn.textContent = tx("Button text on this color has a contrast of only {0}:1; at least 4.5:1 is recommended.", ratio(c.text));
    }
    const warned = [!pageWarn.hidden && pageWarn.id, !textWarn.hidden && textWarn.id].filter(Boolean).join(" ");
    if (warned) code.setAttribute("aria-describedby", warned);
    else code.removeAttribute("aria-describedby");
    // The preview uses this colour in the theme on screen now.
    const t = d.accentColor ? accentTokens(d.accentColor)[darkTheme() ? "dark" : "light"] : null;
    preview.style.cssText = t ? Object.entries(t).map(([k, v]) => `${k}:${v}`).join(";") : "";
    preview.replaceChildren(
      h("div", { class: "brand-preview-side" }, brand(tx("Admin console"), d), h("span", { class: "nav-item", "aria-current": "page" }, tx("Settings"))),
      h("div", { class: "brand-preview-main" }, h("span", { class: "btn primary" }, tx("Save")), d.supportContact ? supportLine(d) : h("p", { class: "small muted", text: tx("No support contact.") })),
    );
  }
  for (const input of [name, subtitle, contact]) input.addEventListener("input", update);
  update();

  async function save(body, done) {
    try {
      const r = await api("PATCH", "/settings", { brand: body });
      setBrand(r.brand, "console");
      refreshSignInCache();
      clean();
      done(r.brand);
    } catch (err) {
      msg.replaceChildren(errorNotice(err, msg.closest("form")));
    }
  }

  const card = h(
    "div",
    { class: "card" },
    h("h2", { text: tx("Console look") }),
    h("p", { class: "muted small", text: tx("Make the console look like your organization's own tool. Everyone who signs in sees it. The sign-in page shows it too when this server has only one organization.") }),
    h(
      "form",
      {
        class: "brand-form",
        onsubmit: (e) =>
          busySubmit(e, async () => {
            if (code.value.trim() && !parseHex(code.value)) {
              msg.replaceChildren(notice(tx("Enter the color as a code like #1a5fb4, or leave it empty for the default."), true));
              code.focus();
              return;
            }
            const body = { ...draft() };
            if (!logoChanged) delete body.logo;
            await save(body, () => {
              logoChanged = false;
              msg.replaceChildren(notice(tx("Saved. The console now uses this look.")));
            });
          }),
      },
      h(
        "div",
        { class: "two" },
        field(tx("Name"), name, tx("Shown in the menu, on the sign-in page and in the browser tab. Empty: {0}.", PRODUCT_NAME)),
        field(tx("Subtitle"), subtitle, tx("The line under the name. Empty: \"Admin console\" in each person's language.")),
      ),
      // Logo and colour are groups of controls, shown unboxed like the fields beside them.
      h(
        "div",
        { class: "two" },
        h(
          "fieldset",
          { class: "field" },
          h("legend", { text: tx("Logo or icon") }),
          h("div", { class: "logo-field" }, logoBox, h("div", {}, h("div", { class: "row" }, choose, removeLogo, file), h("p", { class: "hint", text: tx("PNG, JPEG or WebP, up to {0} KB. A square image works best. Also used as the icon of the browser tab.", fmtNumber(LOGO_MAX_BYTES / 1024)) }))),
          logoMsg,
        ),
        h(
          "fieldset",
          { class: "field" },
          h("legend", { text: tx("Accent color") }),
          h("div", { class: "row" }, picker, code, resetAccent),
          h("p", { class: "hint", text: tx("Buttons, links and highlights. The text color on buttons and the shade for the dark theme are worked out automatically.") }),
          pageWarn,
          textWarn,
        ),
      ),
      h("div", { class: "two" }, field(tx("Support contact"), contact, tx("Shown in the account menu and on the sign-in page as \"Need help? …\". An e-mail address or an https:// address becomes a link."))),
      h("div", { class: "brand-preview-wrap" }, h("p", { class: "small muted", text: tx("Preview") }), preview),
      msg,
      h(
        "div",
        { class: "row" },
        h("button", { class: "btn primary", type: "submit", text: tx("Save") }),
        h("button", {
          class: "btn",
          type: "button",
          text: tx("Restore the default look"),
          onclick: (e) =>
            busy(e.currentTarget, async () => {
              if (!(await confirmAction(tx("Remove the name, logo, color and support contact set here? The console goes back to its default look."), tx("Restore"), { danger: false }))) return;
              await save({ name: null, subtitle: null, logo: null, accentColor: null, supportContact: null }, () => route());
            }),
        }),
      ),
    ),
  );
  // Leaving Settings with changes not saved asks first.
  const clean = guardUnsaved(card.querySelector("form"));
  return card;
}
