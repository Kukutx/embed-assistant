import { allowed } from "../lib/auth.js";
import { tx } from "../lib/i18n.js";
import { api, confirmAction, csv, errorText, field, fmtDate, h, modal, notice, present, showError } from "../lib/ui.js";
import { refreshLater, route } from "../lib/nav.js";
import { answersDialog } from "./answers.js";

export async function knowledge(main) {
  const list = await api("GET", "/sources");
  const badge = (s) => h("span", { class: `badge ${s === "succeeded" ? "ok" : s === "failed" ? "bad" : s === "idle" ? "" : "warn"}`, text: SOURCE_STATUS[s] ?? s });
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
                    s.type === "api" && !canEditApi() ? h("div", { class: "muted small", text: tx("Only the Owner and Admin roles can change it.") }) : null,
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
                    s.type === "api" && !canEditApi() ? null : h("button", { class: "btn", onclick: () => sourceEdit(s), text: tx("Edit") }),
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
/** API sources keep credentials and the server calls them: adding, changing and testing one needs config:write (sync and delete do not). */
const canEditApi = () => allowed("config:write");
const SOURCE_STATUS = { idle: tx("ready"), queued: tx("queued"), running: tx("updating"), succeeded: tx("up to date"), failed: tx("update failed") };
const SOURCE_TYPES = {
  website: tx("Website (follow links)"),
  sitemap: tx("Sitemap or llms.txt"),
  url: tx("Single page"),
  api: tx("API (JSON)"),
  manual: tx("Manual / API push"),
  answers: tx("Verified answers"),
};

function sourceForm(done) {
  const f = {
    name: h("input", { required: true, placeholder: tx("Help center") }),
    type: h("select", {}, Object.entries(SOURCE_TYPES).map(([value, text]) => h("option", { value, text, disabled: value === "api" && !canEditApi() }))),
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
  // Why the API type is unavailable, read with the type list.
  const apiNote = canEditApi() ? null : h("p", { id: "source-api-note", class: "muted small", style: "margin:0", text: tx("API (JSON) sources keep the credentials of another service, which the server then calls: only the Owner and Admin roles can add, change or test them.") });
  if (apiNote) f.type.setAttribute("aria-describedby", apiNote.id);
  const apiBox = apiSettings(null, () => f.url.value.trim());
  const PUSHED_HINTS = {
    manual: tx("Upload files or push documents through the API after adding the source."),
    answers: tx("Questions with the answer your team checked. Assistants follow them over other sources."),
    api: tx("The address of a JSON API (GET). Each item of the list it returns becomes a document; items removed from the API are removed here at the next sync."),
  };
  // Crawl settings only for crawled sources.
  const showType = () => {
    const pushed = isPushed({ type: f.type.value });
    const api = f.type.value === "api";
    for (const el of [urlField, pagesField, syncField]) el.hidden = pushed;
    f.url.required = !pushed;
    f.url.placeholder = api ? "https://example.com/api/v1/news" : "https://example.com/help/";
    urlField.querySelector(".hint").hidden = api;
    pagesField.firstChild.textContent = api ? tx("Max items") : tx("Max pages");
    apiBox.show(api);
    typeHint.textContent = PUSHED_HINTS[f.type.value] ?? "";
    typeHint.hidden = !pushed && !api;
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
            ...(f.type.value === "api" ? { config: apiBox.value() } : {}),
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
    apiNote,
    typeHint,
    urlField,
    apiBox.el,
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
  const apiBox = s.type === "api" ? apiSettings(s, () => f.url.value.trim()) : null;
  apiBox?.show(true);
  const form = h(
    "form",
    {
      onsubmit: async (e) => {
        e.preventDefault();
        try {
          const body = { name: f.name.value.trim(), access: csv(f.access.value) };
          if (crawled) Object.assign(body, { url: f.url.value.trim(), maxPages: Number(f.maxPages.value), syncIntervalHours: Number(f.sync.value) || null });
          if (apiBox) body.config = apiBox.value();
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
    apiBox?.el,
    field(tx("Access tags"), f.access, tx("Changing tags applies to all stored documents immediately.")),
    crawled ? h("div", { class: "two" }, field(apiBox ? tx("Max items") : tx("Max pages"), f.maxPages), field(tx("Keep in sync"), f.sync)) : null,
    msg,
    h("div", { class: "row" }, h("button", { class: "btn primary", type: "submit", text: tx("Save") })),
  );
  const dlg = modal(tx("Edit {0}", s.name), form, apiBox ? { wide: true } : undefined);
}

const BODY_FORMATS = [["text", tx("Plain text")], ["markdown", tx("Markdown")], ["html", tx("HTML")]];
const PAGINATION = [
  ["none", tx("None (one request)")],
  ["page", tx("Page number")],
  ["offset", tx("Offset")],
  ["cursor", tx("Cursor")],
  ["nextUrl", tx("Next page URL")],
];

/**
 * Settings of an API source: headers (write-only), where the items are, field mapping, body format,
 * templates and pagination, with a test that shows the first documents without saving.
 */
function apiSettings(s, currentUrl) {
  const c = s?.config ?? {};
  const fields = c.fields ?? {};
  const p = c.pagination ?? { type: "none" };
  const select = (options, value) => {
    const el = h("select", {}, options.map(([v, t]) => h("option", { value: v, text: t })));
    el.value = value;
    return el;
  };
  const f = {
    headers: h("textarea", { class: "mono", rows: 2, value: "", placeholder: c.headerNames?.length ? tx("Configured: {0}. Leave empty to keep.", c.headerNames.join(", ")) : '{ "Authorization": "Bearer …" }' }),
    itemsPath: h("input", { class: "mono", value: c.itemsPath ?? "", placeholder: tx("empty = the response is the list") }),
    title: h("input", { class: "mono", value: fields.title ?? "", placeholder: "title" }),
    body: h("input", { class: "mono", value: Array.isArray(fields.body) ? fields.body.join(", ") : (fields.body ?? ""), placeholder: "body, summary" }),
    id: h("input", { class: "mono", value: fields.id ?? "", placeholder: "id" }),
    url: h("input", { class: "mono", value: fields.url ?? "", placeholder: "link" }),
    published: h("input", { class: "mono", value: fields.published ?? "", placeholder: "date" }),
    modified: h("input", { class: "mono", value: fields.modified ?? "", placeholder: "updated_at" }),
    bodyFormat: select(BODY_FORMATS, c.bodyFormat ?? "text"),
    template: h("textarea", { class: "mono", rows: 3, value: c.template ?? "", placeholder: "# {{title}}\n\n{{body}}" }),
    urlTemplate: h("input", { class: "mono", value: c.urlTemplate ?? "", placeholder: "https://example.com/news/{{id}}" }),
    pagination: select(PAGINATION, p.type),
    param: h("input", { class: "mono", value: p.param ?? "" }),
    sizeParam: h("input", { class: "mono", value: p.sizeParam ?? "", placeholder: "per_page" }),
    size: h("input", { type: "number", min: 1, max: 1000, value: p.size ?? "" }),
    cursorPath: h("input", { class: "mono", value: p.cursorPath ?? "", placeholder: "meta.next_cursor" }),
    nextPath: h("input", { class: "mono", value: p.nextPath ?? "", placeholder: "links.next" }),
  };
  const paramField = field(tx("Query parameter"), f.param);
  const sizeFields = h("div", { class: "two" }, field(tx("Page size parameter (optional)"), f.sizeParam), field(tx("Page size (optional)"), f.size, tx("A shorter page is the last one.")));
  const cursorField = field(tx("Cursor in the response"), f.cursorPath, tx("Dotted path of the next cursor, e.g. meta.next_cursor."));
  const nextField = field(tx("Next page URL in the response"), f.nextPath, tx("Dotted path of the next page's address, e.g. links.next."));
  const showPagination = () => {
    const t = f.pagination.value;
    paramField.hidden = !["page", "offset", "cursor"].includes(t);
    f.param.placeholder = { page: "page", offset: "offset", cursor: "cursor" }[t] ?? "";
    sizeFields.hidden = !["page", "offset", "cursor"].includes(t);
    cursorField.hidden = t !== "cursor";
    f.cursorPath.required = t === "cursor";
    nextField.hidden = t !== "nextUrl";
    f.nextPath.required = t === "nextUrl";
  };
  f.pagination.addEventListener("change", showPagination);
  showPagination();

  const value = () => {
    const opt = (k, el) => (el.value.trim() ? { [k]: el.value.trim() } : {});
    const body = csv(f.body.value);
    const t = f.pagination.value;
    const config = {
      itemsPath: f.itemsPath.value.trim(),
      fields: { title: f.title.value.trim(), body: body.length === 1 ? body[0] : body, ...opt("id", f.id), ...opt("url", f.url), ...opt("published", f.published), ...opt("modified", f.modified) },
      bodyFormat: f.bodyFormat.value,
      ...opt("template", f.template),
      ...opt("urlTemplate", f.urlTemplate),
      pagination: {
        type: t,
        ...(["page", "offset", "cursor"].includes(t) ? { ...opt("param", f.param), ...opt("sizeParam", f.sizeParam), ...(f.size.value ? { size: Number(f.size.value) } : {}) } : {}),
        ...(t === "cursor" ? opt("cursorPath", f.cursorPath) : {}),
        ...(t === "nextUrl" ? opt("nextPath", f.nextPath) : {}),
      },
    };
    if (f.headers.value.trim()) {
      try {
        config.headers = JSON.parse(f.headers.value);
      } catch {
        throw new Error(tx("Headers must be a JSON object, e.g. {\"Authorization\": \"Bearer …\"}."));
      }
    }
    return config;
  };

  const out = h("div");
  const testBtn = h("button", {
    class: "btn",
    type: "button",
    text: tx("Test"),
    onclick: async () => {
      testBtn.disabled = true;
      out.replaceChildren(h("p", { class: "muted", text: tx("Reading the API…") }));
      try {
        const r = await api("POST", "/sources/test-api", { url: currentUrl(), config: value(), ...(s ? { sourceId: s.id } : {}) });
        out.replaceChildren(
          h("p", { class: "small", text: tx("{0} items in the first page. The first documents, as they will be stored:", r.itemCount) }),
          ...(r.documents.length
            ? r.documents.map((d) =>
                h(
                  "div",
                  { class: "card", style: "margin-top:8px" },
                  h("strong", { text: d.title }),
                  h("div", { class: "small muted", text: [d.url, d.published && tx("published {0}", d.published), `id: ${d.externalId}`].filter(Boolean).join(" · ") }),
                  h("pre", { style: "white-space:pre-wrap;overflow-wrap:anywhere;max-height:220px;overflow:auto", text: d.content }),
                ),
              )
            : [h("p", { class: "muted", text: tx("No item yields a document: check the title and content fields.") })]),
        );
      } catch (err) {
        out.replaceChildren(notice(errorText(err), true));
      } finally {
        testBtn.disabled = false;
      }
    },
  });

  const el = h(
    "fieldset",
    { class: "box" },
    h("legend", { text: tx("API settings") }),
    h("p", { class: "muted small", style: "margin:0", text: tx("Only GET requests are supported. Put the authentication (API key, bearer token) in the headers.") }),
    field(tx("Headers (JSON, stored encrypted)"), f.headers, tx("For example an API key or bearer token. Never shown again after saving.")),
    field(tx("Items path"), f.itemsPath, tx("Where the list is in the response, as a dotted path (e.g. data.items). Leave empty when the response is the list itself.")),
    h("div", { class: "two" }, field(tx("Title field (required)"), f.title), field(tx("Content fields (required)"), f.body, tx("One or more, comma-separated, joined in this order."))),
    h("div", { class: "two" }, field(tx("ID field (optional)"), f.id, tx("A stable key of each item. Without it, title and date identify the item.")), field(tx("URL field (optional)"), f.url)),
    h("div", { class: "two" }, field(tx("Publication date field (optional)"), f.published), field(tx("Last update field (optional)"), f.modified)),
    h("div", { class: "two" }, field(tx("Content format"), f.bodyFormat), field(tx("URL template (optional)"), f.urlTemplate, tx("For items without their own address, e.g. https://example.com/news/{{id}}."))),
    field(tx("Document template (optional)"), f.template, tx("The document text, with {{field}} placeholders (dotted paths allowed). Empty: the title, then the content fields.")),
    field(tx("Pagination"), f.pagination),
    paramField,
    sizeFields,
    cursorField,
    nextField,
    h("div", { class: "row" }, testBtn),
    out,
  );
  return {
    el,
    value,
    /** Shown (and its required fields enforced) only for API sources. */
    show(on) {
      el.hidden = !on;
      f.title.required = on;
      f.body.required = on;
      f.cursorPath.required = on && f.pagination.value === "cursor";
      f.nextPath.required = on && f.pagination.value === "nextUrl";
    },
  };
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
                h("tr", {}, h("td", { text: r.name }), h("td", {}, r.error ? h("span", { class: "bad", text: r.error }) : h("span", { class: "badge ok", text: r.changed ? tx("saved") : tx("unchanged") })), h("td", { class: "small muted", text: r.title ?? "" })),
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
    // Only manual sources accept pushed documents: crawled and API sources are kept in sync by the server.
    const pushForm = s.type !== "manual" ? [] : [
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
    ];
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
      ...pushForm,
    );
  };
  load().catch((err) => body.replaceChildren(notice(errorText(err), true)));
}

