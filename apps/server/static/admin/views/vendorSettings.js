// ------------------------------------------------------------------ settings: vendor details (one set for the installation)
import { LANG, tx } from "../lib/i18n.js";
import { api, busySubmit, errorNotice, field, fmtDate, guardUnsaved, h, notice } from "../lib/ui.js";

/** A country by its name in the console's language (the code when the browser has no name for it). */
function countryName(code) {
  try {
    return new Intl.DisplayNames([LANG], { type: "region" }).of(code) ?? code;
  } catch {
    return code;
  }
}

/** Who supplies and runs this installation (GET/PATCH /settings/vendor); read-only when a platform operator sets it. */
export function vendorCard(view) {
  const v = view.vendor;
  const ro = !view.editable;
  const text = (name, max, placeholder) => h("input", { name, value: v[name] ?? "", maxlength: max, readonly: ro, placeholder });
  const f = {
    legalName: text("legalName", 200, tx("e.g. Example S.r.l.")),
    address: text("address", 500, tx("Street, postcode, town, country")),
    privacyContact: text("privacyContact", 300, tx("e.g. dpo@example.com")),
    securityContact: text("securityContact", 300, "security@example.com"),
    supportPeriodMonths: h("input", { name: "supportPeriodMonths", type: "number", min: 1, max: 600, step: 1, inputmode: "numeric", value: v.supportPeriodMonths ?? "", readonly: ro }),
    hostingProvider: text("hostingProvider", 200, tx("e.g. the cloud provider or data centre")),
    // The server's list, each marked when in the EU, by name in the console's language.
    hostingCountry: h(
      "select",
      { name: "hostingCountry", disabled: ro },
      h("option", { value: "", text: tx("Not set") }),
      [...view.countries]
        .map((c) => ({ ...c, name: countryName(c.code) }))
        .sort((a, b) => a.name.localeCompare(b.name, LANG))
        .map((c) => h("option", { value: c.code, text: c.eu ? `${c.name} · ${tx("EU")}` : c.name, selected: c.code === v.hostingCountry })),
    ),
  };
  const eu = new Map(view.countries.map((c) => [c.code, c.eu]));
  const countryHint = h("span", { class: "hint", id: "vendor-country-hint" });
  const showCountry = () => {
    const code = f.hostingCountry.value;
    countryHint.textContent = !code
      ? tx("Not set: models on your own network count as region not known.")
      : eu.get(code)
        ? tx("In the European Union: models on your own network count as processing data in the EU.")
        : tx("Outside the European Union: models on your own network count as processing data outside the EU.");
  };
  f.hostingCountry.addEventListener("change", showCountry);
  f.hostingCountry.setAttribute("aria-describedby", countryHint.id);
  showCountry();
  const saved = h("p", { class: "muted small" });
  const showSaved = (x) => {
    saved.hidden = !x.updatedAt;
    saved.textContent = !x.updatedAt ? "" : x.updatedBy ? tx("Last saved by {0} on {1}.", x.updatedBy, fmtDate(x.updatedAt)) : tx("Last saved on {0}.", fmtDate(x.updatedAt));
  };
  showSaved(view);
  const msg = h("div");
  const form = h(
    "form",
    {
      onsubmit: (e) =>
        busySubmit(e, async () => {
          const value = (el) => el.value.trim() || null;
          try {
            const next = await api("PATCH", "/settings/vendor", {
              legalName: value(f.legalName),
              address: value(f.address),
              privacyContact: value(f.privacyContact),
              securityContact: value(f.securityContact),
              supportPeriodMonths: f.supportPeriodMonths.value ? Number(f.supportPeriodMonths.value) : null,
              hostingProvider: value(f.hostingProvider),
              hostingCountry: f.hostingCountry.value || null,
            });
            done();
            showSaved(next);
            msg.replaceChildren(notice(tx("Saved.")));
          } catch (err) {
            msg.replaceChildren(errorNotice(err, form));
          }
        }),
    },
    h("p", { class: "muted", text: tx("Who supplies and runs this installation, for the documents a data-protection officer or a tender asks for. One set for the whole server. Leave a field empty until you know it.") }),
    ro ? h("p", { class: "notice small", text: tx("Set by the operator of this server.") }) : null,
    h("div", { class: "two" }, field(tx("Legal name"), f.legalName), field(tx("Registered address"), f.address)),
    h(
      "div",
      { class: "two" },
      field(tx("Data protection officer or privacy contact"), f.privacyContact, tx("A name, an e-mail address or a page.")),
      field(tx("Security contact"), f.securityContact, tx("An e-mail address or an https:// page where people report a vulnerability.")),
    ),
    h(
      "div",
      { class: "two" },
      field(tx("Support period (months)"), f.supportPeriodMonths, tx("How long each version receives security updates after its release.")),
      field(tx("Hosting provider"), f.hostingProvider, tx("Who hosts the server: a cloud provider, a data centre or the organization itself.")),
    ),
    h("label", {}, tx("Hosting country"), f.hostingCountry, countryHint),
    saved,
    msg,
    ro ? null : h("div", { class: "row" }, h("button", { class: "btn primary", type: "submit", text: tx("Save") })),
  );
  f.hostingCountry.dataset.label = tx("Hosting country");
  const done = guardUnsaved(form);
  // A named region, so assistive technology (and tests) find it by its title.
  return h("section", { class: "card", "aria-labelledby": "vendor-title" }, h("h2", { id: "vendor-title", text: tx("Vendor details") }), form);
}
