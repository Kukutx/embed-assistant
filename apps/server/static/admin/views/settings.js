// ------------------------------------------------------------------ settings
import { plural, tx } from "../lib/i18n.js";
import { accessLabel, announce, api, busySubmit, confirmAction, csv, errorNotice, field, fmtDate, fmtNumber, guardUnsaved, h, headRow, MAX_TOKEN_BUDGET, modal, notice, safely } from "../lib/ui.js";
import { render } from "../lib/nav.js";
import { isOwner, me } from "../lib/auth.js";
import { secretBox } from "./widgets.js";
import { brandCard } from "./brandSettings.js";
import { vendorCard } from "./vendorSettings.js";

/** What a key may do, by its scope; the first is the form's default, so the narrower one. */
const SCOPES = () => ({ mcp: tx("Knowledge for AI tools (MCP)"), admin: tx("Full admin access") });
/** Keys with full admin access hold every permission: only an Owner creates, renames or revokes them. */
const ownerOnly = (scopes) => scopes.includes("admin") && !isOwner();

export async function settings(main) {
  const [st, keys, vendor] = await Promise.all([api("GET", "/settings"), api("GET", "/keys"), api("GET", "/settings/vendor")]);
  // Empty fields use the server's defaults: show them, so an empty field is never a guess.
  const defaults = st.serverDefaults ?? {};
  const days = (n) => plural(n, tx("{0} day", n), tx("{0} days", n));
  // The retention period decides when conversations are deleted: only an Owner changes it.
  const owner = isOwner();
  const retention = h("input", { type: "number", name: "retentionDays", min: 1, max: 3650, step: 1, value: st.retentionDays ?? "", readonly: !owner, placeholder: defaults.retentionDays ? tx("Server default: {0}", days(defaults.retentionDays)) : tx("Keep forever") });
  // Shown while nothing is ever deleted: personal data should not be kept longer than needed.
  const retentionWarning = h("p", {
    id: "retention-warning",
    class: "notice warn small",
    style: "margin:0",
    text: owner
      ? tx("Conversations are never deleted. Personal data should not be kept longer than needed (GDPR): set a retention period.")
      : tx("Conversations are never deleted. Personal data should not be kept longer than needed (GDPR): ask an Owner to set a retention period."),
  });
  const checkRetention = () => {
    const forever = !(Number(retention.value) > 0) && !defaults.retentionDays;
    retentionWarning.hidden = !forever;
    if (forever) retention.setAttribute("aria-describedby", retentionWarning.id);
    else retention.removeAttribute("aria-describedby");
  };
  retention.addEventListener("input", checkRetention);
  checkRetention();
  const budget = h("input", {
    type: "number",
    name: "dailyTokenBudget",
    min: 1,
    max: MAX_TOKEN_BUDGET,
    step: 1,
    value: st.dailyTokenBudget ?? "",
    placeholder: defaults.dailyTokenBudget ? tx("Server default: {0}", fmtNumber(defaults.dailyTokenBudget)) : tx("No daily limit."),
  });
  const digest = h("input", { type: "checkbox", checked: !!st.weeklyDigest, "aria-describedby": "digest-hint" });
  const msg = h("div");
  const dataForm = h(
    "form",
    {
      onsubmit: (e) =>
        busySubmit(e, async () => {
          try {
            await api("PATCH", "/settings", {
              ...(owner ? { retentionDays: retention.value ? Number(retention.value) : null } : {}),
              dailyTokenBudget: budget.value ? Number(budget.value) : null,
              weeklyDigest: digest.checked,
            });
            saved();
            msg.replaceChildren(notice(tx("Saved.")));
          } catch (err) {
            msg.replaceChildren(errorNotice(err, dataForm));
          }
        }),
    },
    h(
      "div",
      { class: "two" },
      field(
        tx("Delete conversations after (days)"),
        retention,
        !owner
          ? tx("Only an Owner can change how long conversations are kept.")
          : defaults.retentionDays
            ? tx("90–180 days is recommended. Empty: the server's default ({0}). Deletion is permanent.", days(defaults.retentionDays))
            : tx("90–180 days is recommended. Empty keeps them forever. Deletion is permanent."),
      ),
      field(
        tx("Daily token budget per widget"),
        budget,
        tx("For each widget without its own budget; every widget counts separately. A widget that uses up its budget answers only with quotes and links from your knowledge until midnight UTC."),
      ),
    ),
    retentionWarning,
    h("div", {}, h("label", { class: "check" }, digest, tx("Weekly insights digest")), h("p", { id: "digest-hint", class: "muted small check-hint", text: tx("Every 7 days, analyze the week's questions into topics with suggested articles (Insights) and send them to webhooks subscribed to insights.digest, e.g. to post in your team chat.") })),
    msg,
    h("div", { class: "row" }, h("button", { class: "btn primary", type: "submit", text: tx("Save") })),
  );
  const saved = guardUnsaved(dataForm);

  main.append(
    h("div", { class: "card" }, h("h2", { text: tx("Data and usage") }), dataForm),
    brandCard(st.brand),
    vendorCard(vendor),
    keysCard(keys),
    eraseCard(),
  );
}

/** API keys: the list, renaming and revoking, and new keys (each new secret stays on screen until the page changes). */
function keysCard(keys) {
  const rows = h("tbody");
  const draw = (list) => rows.replaceChildren(...list.map(keyRow));
  const reload = async () => draw(await api("GET", "/keys"));
  const keyRow = (k) =>
    h(
      "tr",
      {},
      h("td", {}, h("strong", { dir: "auto", text: k.name }), h("div", { class: "small mono muted", text: `${k.prefix}…` })),
      h(
        "td",
        {},
        k.scopes.map((x) => h("span", { class: "badge", text: SCOPES()[x] ?? x })),
        k.scopes.includes("mcp") ? h("div", { class: "small muted", text: tx("access: {0}", k.access.map(accessLabel).join(", ")) }) : null,
      ),
      h("td", { class: "small", text: k.lastUsedAt ? fmtDate(k.lastUsedAt) : tx("never") }),
      ownerOnly(k.scopes)
        ? h("td", { class: "small muted", text: tx("Only an Owner can change this key.") })
        : h(
            "td",
            { class: "row" },
            renameKey(k, reload),
            // The server does not revoke the key in use: sign in another way to revoke it.
            me?.type === "api_key" && me.id === k.id
              ? h("span", { class: "small muted", text: tx("This is the key you are signed in with.") })
              : h("button", {
                  class: "btn danger",
                  type: "button",
                  text: tx("Revoke"),
                  onclick: safely(async () => {
                    if (!(await confirmAction(tx("Revoke \"{0}\"?", k.name), tx("Revoke")))) return;
                    await api("DELETE", `/keys/${k.id}`);
                    await reload();
                    announce(tx("Key revoked."));
                  }),
                }),
          ),
    );
  draw(keys);

  const name = h("input", { name: "name", placeholder: tx("Key name"), required: true, maxlength: 100 });
  const scope = h("select", { name: "scopes" }, Object.entries(SCOPES()).filter(([v]) => !ownerOnly([v])).map(([v, t]) => h("option", { value: v, text: t })));
  const access = h("input", { name: "access", value: "public", placeholder: tx("e.g. public, users, staff") });
  const accessField = field(tx("Knowledge the key may read"), access, tx("Comma-separated access tags: public is everyone's knowledge; add your groups for restricted knowledge."));
  const showAccess = () => (accessField.hidden = scope.value !== "mcp");
  scope.addEventListener("change", showAccess);
  showAccess();
  const msg = h("div");
  // The secrets of the keys made on this visit, newest first: making another one does not hide them.
  const created = h("div");
  const form = h(
    "form",
    {
      style: "margin-top:12px",
      onsubmit: (e) =>
        busySubmit(e, async () => {
          try {
            const r = await api("POST", "/keys", { name: name.value.trim(), scopes: [scope.value], access: scope.value === "mcp" ? csv(access.value) : ["public"] });
            msg.replaceChildren();
            const mcp = scope.value === "mcp";
            created.prepend(
              h(
                "div",
                {},
                h("p", { text: tx("Key \"{0}\" created.", r.apiKey?.name ?? name.value.trim()) }),
                secretBox(r.key, {
                  title: tx("API key (shown once)"),
                  text: mcp
                    ? tx("Copy it now into the MCP settings of your AI tool. Whoever has it can read the knowledge this key may read.")
                    : tx("Copy it now and keep it somewhere safe, such as a password manager. Whoever has it can change everything in this console."),
                }),
              ),
            );
            name.value = "";
            saved();
            await reload();
            announce(tx("Key created. Copy it now: it is shown only once."));
          } catch (err) {
            msg.replaceChildren(errorNotice(err, form));
          }
        }),
    },
    h("div", { class: "two" }, field(tx("Name"), name), field(tx("Scope"), scope)),
    accessField,
    msg,
    h("div", { class: "row" }, h("button", { class: "btn", type: "submit", text: tx("Create key") })),
  );
  const saved = guardUnsaved(form);
  return h("div", { class: "card" }, h("h2", { text: tx("API keys") }), h("table", {}, headRow(tx("Name"), tx("Scope"), tx("Last used"), ""), rows), created, form);
}

/** Erase a visitor's data (right to erasure), with what was found. */
function eraseCard() {
  const subject = h("input", { name: "subjectId", required: true, maxlength: 200, placeholder: tx("user:123 or anon:…") });
  const out = h("div", { "aria-live": "polite" });
  const form = h(
    "form",
    {
      onsubmit: (e) =>
        busySubmit(e, async () => {
          // Erase exactly the visitor named in the question, even if the field changes meanwhile.
          const who = subject.value.trim();
          if (!who || !(await confirmAction(tx("Erase every conversation of {0}?", who), tx("Erase")))) return;
          out.replaceChildren();
          try {
            const r = await api("DELETE", `/subjects/${encodeURIComponent(who)}`);
            const conversations = r.deletedConversations ?? 0;
            const memories = r.deletedMemories ?? 0;
            const lines = [];
            if (conversations) lines.push(plural(conversations, tx("{0} conversation deleted.", conversations), tx("{0} conversations deleted.", conversations)));
            else lines.push(tx("No conversation matched \"{0}\". Check the ID in Conversations, in the Visitor column (for example user:123 or anon:…).", who));
            if (memories) lines.push(tx("What the assistants remembered about this visitor was deleted too."));
            out.replaceChildren(h("div", { class: `notice${conversations || memories ? "" : " warn"} pre`, text: lines.join("\n") }));
          } catch (err) {
            out.replaceChildren(errorNotice(err, form));
          }
        }),
    },
    field(tx("Subject id"), subject, tx("The visitor's ID, as shown in Conversations in the Visitor column.")),
    out,
    h("div", { class: "row" }, h("button", { class: "btn danger", type: "submit", text: tx("Erase") })),
  );
  return h("div", { class: "card" }, h("h2", { text: tx("Erase a visitor's data") }), form);
}

/** Rename button of an API key; the name shows at the bottom of the menu while signed in with that key. */
function renameKey(k, reload) {
  return h("button", {
    class: "btn",
    type: "button",
    text: tx("Rename"),
    onclick: () => {
      const input = h("input", { name: "name", value: k.name, maxlength: 100, required: true });
      const err = h("div");
      const form = h(
        "form",
        {
          onsubmit: (e) =>
            busySubmit(e, async () => {
              try {
                const r = await api("PATCH", `/keys/${k.id}`, { name: input.value.trim() });
                dlg.close();
                // The key in use: the menu shows its name, so draw the console again.
                if (me?.type === "api_key" && me.id === k.id) {
                  me.name = r.name;
                  render();
                } else await reload();
              } catch (error) {
                err.replaceChildren(errorNotice(error, form));
              }
            }),
        },
        field(tx("Name"), input, tx("Shown in this list and, while signed in with this key, at the bottom of the menu.")),
        err,
        h("div", { class: "row end" }, h("button", { class: "btn primary", type: "submit", text: tx("Save") })),
      );
      guardUnsaved(form);
      const dlg = modal(tx("Rename \"{0}\"", k.name), form);
      dlg.classList.add("narrow");
      input.select();
    },
  });
}
