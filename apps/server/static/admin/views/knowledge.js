import { tx } from "../lib/i18n.js";
import { api, confirmAction, csv, errorText, field, fmtDate, h, modal, notice, present, showError } from "../lib/ui.js";
import { refreshLater, route } from "../lib/nav.js";
import { answersDialog } from "./answers.js";

export async function knowledge(main) {
  const list = await api("GET", "/sources");
  const badge = (s) => h("span", { class: `badge ${s === "succeeded" ? "ok" : s === "failed" ? "bad" : s === "idle" ? "" : "warn"}`, text: s });
  main.append(...present(
    h("div", { class: "row", style: "margin-bottom:12px" }, h("button", { class: "btn primary", onclick: () => sourceForm(() => route()), text: tx("Add knowledge") })),
    h(
      "div",
      { class: "card" },
      list.length
        ? h(
            "table",
            {},
            h("thead", {}, h("tr", {}, [tx("Source"), tx("Access"), tx("Status"), tx("Documents"), tx("Last update"), ""].map((t) => h("th", { text: t })))),
            h(
              "tbody",
              {},
              list.map((s) =>
                h(
                  "tr",
                  {},
                  h(
                    "td",
                    {},
                    h("strong", { text: s.name }),
                    h("div", { class: "muted small", text: s.url ? `${SOURCE_TYPES[s.type] ?? s.type}: ${s.url}` : (SOURCE_TYPES[s.type] ?? s.type) }),
                    s.syncIntervalHours ? h("div", { class: "muted small", text: tx("Re-syncs every {0} h", s.syncIntervalHours) }) : null,
                  ),
                  h("td", {}, s.access.map((a) => h("span", { class: "badge", text: a }))),
                  h("td", {}, badge(s.status), s.lastError ? h("div", { class: "small muted", text: s.lastError }) : null),
                  h("td", { text: String(s.documentCount) }),
                  h("td", { class: "small", text: fmtDate(s.lastIngestedAt) }),
                  h(
                    "td",
                    { class: "row" },
                    s.type === "answers"
                      ? h("button", { class: "btn", onclick: () => answersDialog(s), text: tx("Answers") })
                      : h("button", { class: "btn", onclick: () => documentsDialog(s), text: tx("Documents") }),
                    s.type === "manual" ? h("button", { class: "btn", onclick: () => uploadDialog(s), text: tx("Upload files") }) : null,
                    h("button", { class: "btn", onclick: () => sourceEdit(s), text: tx("Edit") }),
                    !isPushed(s)
                      ? h("button", {
                          class: "btn",
                          text: tx("Sync"),
                          disabled: s.status === "queued" || s.status === "running",
                          onclick: async () => {
                            await api("POST", `/sources/${s.id}/sync`);
                            route();
                          },
                        })
                      : null,
                    h("button", {
                      class: "btn danger",
                      text: tx("Delete"),
                      onclick: async () => {
                        if (!(await confirmAction(tx("Delete \"{0}\" and all its documents?", s.name), tx("Delete")))) return;
                        await api("DELETE", `/sources/${s.id}`);
                        route();
                      },
                    }),
                  ),
                ),
              ),
            ),
          )
        : h("p", { class: "muted", text: tx("No knowledge yet. Add a website, a sitemap, or push documents through the API.") }),
    ),
    list.length ? await searchTester() : null,
  ));
  if (list.some((s) => s.status === "queued" || s.status === "running")) refreshLater(() => route(), 3000);
}

/** Question topics: the latest analysis, and a button to run one for the selected period. */
export async function topicsCard(days) {
  const card = h("div", { class: "card", style: "margin-bottom:16px" });
  const draw = async () => {
    const { items } = await api("GET", "/insights/topics").catch(() => ({ items: [] }));
    const latest = items[0];
    const busy = latest && (latest.status === "queued" || latest.status === "running");
    const start = h("button", {
      class: "btn primary",
      type: "button",
      disabled: busy,
      text: busy ? tx("Analysing…") : tx("Analyse the last {0} days", days),
      onclick: async () => {
        try {
          await api("POST", "/insights/topics", { days });
          draw();
        } catch (err) {
          showError(errorText(err));
        }
      },
    });
    const done = items.find((r) => r.status === "completed");
    card.replaceChildren(
      h("div", { class: "top" }, h("h2", { text: tx("Topics") }), start),
      h("p", { class: "muted small", text: tx("Visitor questions grouped by what people need, with how each group went. Groups that go badly come first, with the article to write or fix.") }),
      done ? topicsTable(done) : h("p", { class: "muted", text: busy ? tx("The first analysis is running…") : tx("No analysis yet.") }),
      ...(latest?.status === "failed" ? [h("p", { class: "notice error", text: tx("Last analysis failed: {0}", latest.error ?? tx("unknown error")) })] : []),
    );
    if (busy) setTimeout(() => card.isConnected && draw(), 3000);
  };
  await draw();
  return card;
}

function topicsTable(r) {
  const pctOf = (x) => `${Math.round(x * 100)}%`;
  return h(
    "div",
    {},
    h("p", { class: "small muted", text: tx("{0} – {1} · {2} distinct questions · grouped {3}{4}", fmtDate(r.from), fmtDate(r.to), r.questionCount, r.method === "model" ? tx("by the AI model") : tx("by shared words"), r.trigger === "schedule" ? tx(" · weekly digest") : "") }),
    r.topics.length
      ? h(
          "table",
          {},
          h("thead", {}, h("tr", {}, [tx("Topic"), tx("Questions"), tx("Problems"), tx("Suggested article")].map((t) => h("th", { text: t })))),
          h(
            "tbody",
            {},
            r.topics.map((t) =>
              h(
                "tr",
                {},
                h(
                  "td",
                  {},
                  h("strong", { text: t.name }),
                  h("div", { class: "small muted", text: t.examples.slice(0, 3).map((e) => `“${e}”`).join(" · ") }),
                  t.relatedDocuments.length ? h("div", { class: "small", text: tx("Closest docs: {0}", t.relatedDocuments.map((d) => d.title).join(", ")) }) : null,
                ),
                h("td", { text: String(t.questions) }),
                h(
                  "td",
                  {},
                  h("span", { class: `badge ${t.problemRate >= 0.5 ? "bad" : t.problemRate > 0 ? "warn" : "ok"}`, text: pctOf(t.problemRate) }),
                  h("div", { class: "small muted", text: [t.unanswered && tx("{0} no knowledge", t.unanswered), t.downvoted && tx("{0} rated down", t.downvoted), t.handoffs && tx("{0} to a person", t.handoffs)].filter(Boolean).join(", ") }),
                ),
                h(
                  "td",
                  {},
                  t.suggestion
                    ? h(
                        "div",
                        {},
                        h("strong", { text: `${t.suggestion.action === "update" ? tx("Update") : tx("Write")}: ${t.suggestion.title}` }),
                        t.suggestion.outline.length ? h("ul", { class: "small" }, ...t.suggestion.outline.map((o) => h("li", { text: o }))) : null,
                      )
                    : h("span", { class: "muted small", text: "—" }),
                ),
              ),
            ),
          ),
        )
      : h("p", { class: "muted", text: tx("No questions in this period.") }),
  );
}

/** Try a query against an assistant's knowledge, as a visitor with some access groups would search it. */
async function searchTester() {
  const assistants = await api("GET", "/assistants").catch(() => []);
  if (!assistants.length) return null;
  const pick = h("select", { "aria-label": tx("Assistant") }, ...assistants.map((a) => h("option", { value: a.id, text: a.name })));
  const q = h("input", { type: "search", placeholder: tx("A question visitors ask"), "aria-label": tx("Query"), style: "flex:1;min-width:220px" });
  const groups = h("input", { placeholder: tx("Access groups, comma-separated (optional)"), "aria-label": tx("Access groups"), style: "min-width:220px" });
  const out = h("div", { style: "margin-top:12px" });
  const run = async (e) => {
    e?.preventDefault();
    if (!q.value.trim()) return;
    out.replaceChildren(h("p", { class: "muted", text: tx("Searching…") }));
    try {
      const params = new URLSearchParams({ q: q.value.trim(), ...(groups.value.trim() ? { access: groups.value.trim() } : {}) });
      const r = await api("GET", `/assistants/${pick.value}/search?${params}`);
      out.replaceChildren(
        r.results.length
          ? h(
              "ol",
              { class: "results" },
              ...r.results.map((x) =>
                h(
                  "li",
                  {},
                  /^https?:\/\//i.test(x.url ?? "") ? h("a", { href: x.url, target: "_blank", rel: "noopener noreferrer", text: x.title }) : h("strong", { text: x.title }),
                  h("div", { class: "small muted", text: x.snippet }),
                ),
              ),
            )
          : h("p", { class: "muted", text: tx("Nothing found. Visitors asking this get no grounded answer: add or fix a document.") }),
      );
    } catch (err) {
      out.replaceChildren(h("p", { class: "notice error", text: errorText(err) }));
    }
  };
  return h(
    "div",
    { class: "card", style: "margin-top:16px" },
    h("h2", { text: tx("Test search") }),
    h("p", { class: "muted small", text: tx("The passages an assistant would read for a question (public knowledge plus the access groups you enter). Also available to your site as POST /v1/search.") }),
    h("form", { class: "row", onsubmit: run }, pick, q, groups, h("button", { class: "btn primary", type: "submit", text: tx("Search") })),
    out,
  );
}

/** Sources filled from the console or the API, never crawled. */
const isPushed = (s) => s.type === "manual" || s.type === "answers";
const SOURCE_TYPES = {
  website: tx("Website (follow links)"),
  sitemap: tx("Sitemap or llms.txt"),
  url: tx("Single page"),
  manual: tx("Manual / API push"),
  answers: tx("Verified answers"),
};

function sourceForm(done) {
  const f = {
    name: h("input", { required: true, placeholder: tx("Help center") }),
    type: h("select", {}, Object.entries(SOURCE_TYPES).map(([value, text]) => h("option", { value, text }))),
    url: h("input", { type: "url", placeholder: "https://example.com/help/" }),
    access: h("input", { value: "public" }),
    maxPages: h("input", { type: "number", min: 1, max: 5000, value: "200" }),
    sync: syncSelect(null),
  };
  const msg = h("div");
  const urlField = field(tx("URL"), f.url, tx("Website: the start page; links are followed on the same site under its folder, respecting robots.txt. Sitemap: a sitemap.xml or llms.txt."));
  const pagesField = field(tx("Max pages"), f.maxPages);
  const syncField = field(tx("Keep in sync"), f.sync);
  const typeHint = h("p", { class: "muted small" });
  const PUSHED_HINTS = {
    manual: tx("Upload files or push documents through the API after adding the source."),
    answers: tx("Questions with the answer your team checked. Assistants follow them over other sources."),
  };
  // Crawl settings only for crawled sources.
  const showType = () => {
    const pushed = isPushed({ type: f.type.value });
    for (const el of [urlField, pagesField, syncField]) el.hidden = pushed;
    f.url.required = !pushed;
    typeHint.textContent = PUSHED_HINTS[f.type.value] ?? "";
    typeHint.hidden = !pushed;
  };
  f.type.addEventListener("change", showType);
  showType();
  const form = h(
    "form",
    {
      onsubmit: async (e) => {
        e.preventDefault();
        const pushed = isPushed({ type: f.type.value });
        try {
          const created = await api("POST", "/sources", {
            name: f.name.value.trim(),
            type: f.type.value,
            url: pushed ? null : f.url.value.trim(),
            access: csv(f.access.value),
            maxPages: Number(f.maxPages.value),
            syncIntervalHours: pushed ? null : Number(f.sync.value) || null,
          });
          dlg.close();
          // A new answers source opens straight on its (empty) list of answers.
          if (created.type === "answers") answersDialog(created);
          else done();
        } catch (err) {
          msg.replaceChildren(notice(errorText(err), true));
        }
      },
    },
    h("div", { class: "two" }, field(tx("Name"), f.name), field(tx("Type"), f.type)),
    typeHint,
    urlField,
    h("div", { class: "two" }, field(tx("Access tags"), f.access, tx("public = everyone; users = any signed-in user; other tags = users whose token lists them in groups.")), pagesField),
    syncField,
    msg,
    h("div", { class: "row" }, h("button", { class: "btn primary", type: "submit", text: tx("Add") })),
  );
  const dlg = modal(tx("Add knowledge"), form);
}

const SYNC_OPTIONS = [[0, tx("Only when I click Sync")], [6, tx("Every 6 hours")], [24, tx("Daily")], [168, tx("Weekly")]];
function syncSelect(current) {
  const opts = SYNC_OPTIONS.some(([v]) => v === (current ?? 0)) ? SYNC_OPTIONS : [...SYNC_OPTIONS, [current, tx("Every {0} hours", current)]];
  const sel = h("select", {}, opts.map(([v, t]) => h("option", { value: String(v), text: t })));
  sel.value = String(current ?? 0);
  return sel;
}

function sourceEdit(s) {
  const f = {
    name: h("input", { value: s.name, required: true }),
    url: h("input", { type: "url", value: s.url ?? "" }),
    access: h("input", { value: s.access.join(", ") }),
    maxPages: h("input", { type: "number", min: 1, max: 5000, value: String(s.maxPages) }),
    sync: syncSelect(s.syncIntervalHours),
  };
  const msg = h("div");
  const crawled = !isPushed(s);
  const form = h(
    "form",
    {
      onsubmit: async (e) => {
        e.preventDefault();
        try {
          const body = { name: f.name.value.trim(), access: csv(f.access.value) };
          if (crawled) Object.assign(body, { url: f.url.value.trim(), maxPages: Number(f.maxPages.value), syncIntervalHours: Number(f.sync.value) || null });
          await api("PATCH", `/sources/${s.id}`, body);
          dlg.close();
          route();
        } catch (err) {
          msg.replaceChildren(notice(errorText(err), true));
        }
      },
    },
    field(tx("Name"), f.name),
    crawled ? field(tx("URL"), f.url) : null,
    field(tx("Access tags"), f.access, tx("Changing tags applies to all stored documents immediately.")),
    crawled ? h("div", { class: "two" }, field(tx("Max pages"), f.maxPages), field(tx("Keep in sync"), f.sync)) : null,
    msg,
    h("div", { class: "row" }, h("button", { class: "btn primary", type: "submit", text: tx("Save") })),
  );
  const dlg = modal(tx("Edit {0}", s.name), form);
}

function uploadDialog(s) {
  const input = h("input", { type: "file", multiple: true, accept: ".pdf,.docx,.md,.markdown,.txt,.html,.htm,.csv,.json" });
  const out = h("div");
  const btn = h("button", { class: "btn primary", type: "submit", text: tx("Upload") });
  const form = h(
    "form",
    {
      onsubmit: async (e) => {
        e.preventDefault();
        if (!input.files.length) return;
        const fd = new FormData();
        for (const file of input.files) fd.append("file", file);
        btn.disabled = true;
        out.replaceChildren(h("p", { class: "muted", text: tx("Reading {0} file(s)…", input.files.length) }));
        try {
          const { results } = await api("POST", `/sources/${s.id}/files`, fd);
          out.replaceChildren(
            h(
              "table",
              {},
              h("tbody", {}, results.map((r) =>
                h("tr", {}, h("td", { text: r.name }), h("td", {}, r.error ? h("span", { class: "bad", text: r.error }) : h("span", { class: "badge ok", text: r.changed ? "added" : "unchanged" })), h("td", { class: "small muted", text: r.title ?? "" })),
              )),
            ),
          );
        } catch (err) {
          out.replaceChildren(notice(errorText(err), true));
        } finally {
          btn.disabled = false;
        }
      },
    },
    field(tx("Files"), input, tx("PDF, Word (.docx), Markdown, HTML or text, up to 20 MB each. A file with the same name replaces the earlier version. Scanned PDFs need OCR first.")),
    h("div", { class: "row" }, btn),
    out,
  );
  const dlg = modal(tx("Upload to {0}", s.name), form, { wide: true });
  dlg.addEventListener("close", () => route());
}

async function documentsDialog(s) {
  const body = h("div", {}, h("p", { class: "muted", text: tx("Loading…") }));
  modal(tx("{0} · documents", s.name), body, { wide: true });
  const load = async () => {
    const docs = await api("GET", `/sources/${s.id}/documents?limit=500`);
    const f = {
      title: h("input", { required: true }),
      url: h("input", { type: "url", placeholder: tx("optional") }),
      content: h("textarea", { required: true, rows: 8, placeholder: tx("Markdown or plain text") }),
    };
    const msg = h("div");
    body.replaceChildren(
      docs.length
        ? h(
            "table",
            {},
            h("thead", {}, h("tr", {}, [tx("Title"), tx("Chunks"), tx("Updated"), ""].map((t) => h("th", { text: t })))),
            h(
              "tbody",
              {},
              docs.map((d) =>
                h(
                  "tr",
                  {},
                  h("td", {}, d.url ? h("a", { href: d.url, target: "_blank", rel: "noopener noreferrer", text: d.title }) : d.title),
                  h("td", { text: String(d.chunkCount) }),
                  h("td", { class: "small", text: fmtDate(d.updatedAt) }),
                  h("td", {}, h("button", {
                    class: "btn danger",
                    text: tx("Delete"),
                    onclick: async () => {
                      await api("DELETE", `/sources/${s.id}/documents/${d.id}`);
                      load();
                    },
                  })),
                ),
              ),
            ),
          )
        : h("p", { class: "muted", text: tx("No documents.") }),
      h("h2", { style: "margin-top:20px", text: tx("Add or replace a document") }),
      h(
        "form",
        {
          onsubmit: async (e) => {
            e.preventDefault();
            try {
              await api("PUT", `/sources/${s.id}/documents`, { title: f.title.value.trim(), url: f.url.value.trim() || null, content: f.content.value });
              load();
            } catch (err) {
              msg.replaceChildren(notice(errorText(err), true));
            }
          },
        },
        h("div", { class: "two" }, field(tx("Title"), f.title), field(tx("URL"), f.url)),
        field(tx("Content"), f.content),
        msg,
        h("div", { class: "row" }, h("button", { class: "btn primary", type: "submit", text: tx("Save document") })),
      ),
    );
  };
  load().catch((err) => body.replaceChildren(notice(errorText(err), true)));
}

