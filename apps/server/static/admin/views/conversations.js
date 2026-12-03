import { tx } from "../lib/i18n.js";
import { api, confirmAction, fmtDate, getKey, h, modal, notice, showError } from "../lib/ui.js";
import { correctButton } from "./answers.js";
import { GUARDRAIL_LABELS } from "./insights.js";

/** Visitor kinds and answer states as the API names them. */
const SUBJECT_KINDS = { user: tx("signed in"), anonymous: tx("anonymous") };
const MESSAGE_STATUS = { streaming: tx("in progress"), failed: tx("error"), cancelled: tx("stopped") };

export async function conversations(main) {
  const table = h("tbody");
  const more = h("button", { class: "btn", text: tx("Load more"), hidden: true });
  let cursor = null;
  const load = async () => {
    const page = await api("GET", `/conversations?limit=50${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    for (const c of page.items) {
      table.append(
        h(
          "tr",
          {},
          h("td", {}, h("button", { class: "btn", onclick: () => transcript(c), text: c.title || tx("(untitled)") }), c.handoffRequestedAt ? [" ", h("span", { class: "badge warn", text: tx("Handoff requested") })] : null),
          h("td", {}, h("span", { class: "badge", text: SUBJECT_KINDS[c.subjectKind] ?? c.subjectKind }), " ", h("span", { class: "small mono muted", text: c.subjectId.slice(0, 40) })),
          h("td", { text: String(c.messageCount) }),
          h("td", { class: "small", text: fmtDate(c.updatedAt) }),
          h(
            "td",
            {},
            h("button", {
              class: "btn danger",
              text: tx("Delete"),
              onclick: async (e) => {
                if (!(await confirmAction(tx("Delete this conversation permanently?"), tx("Delete")))) return;
                await api("DELETE", `/conversations/${c.id}`);
                e.target.closest("tr").remove();
              },
            }),
          ),
        ),
      );
    }
    cursor = page.nextCursor;
    more.hidden = !cursor;
  };
  more.onclick = load;
  main.append(
    h("div", { class: "row", style: "margin-bottom:12px" }, h("button", { class: "btn", text: tx("Export last 30 days (NDJSON)"), onclick: () => download("/conversations/export?days=30", "conversations.ndjson") })),
    h("div", { class: "card" }, h("table", {}, h("thead", {}, h("tr", {}, [tx("Conversation"), tx("Visitor"), tx("Messages"), tx("Last activity"), ""].map((t) => h("th", { text: t })))), table), more),
  );
  await load();
  if (!table.children.length) table.append(h("tr", {}, h("td", { colspan: 5, class: "muted", text: tx("No conversations yet.") })));
}

async function transcript(c) {
  const body = h("div", {}, h("p", { class: "muted", text: tx("Loading…") }));
  modal(c.title || tx("Conversation"), body, { wide: true });
  const [page, traces] = await Promise.all([api("GET", `/conversations/${c.id}/messages?limit=200`), runTraces(c.id)]);
  body.replaceChildren(
    ...page.items.map((m, i) =>
      h(
        "div",
        { class: "msg" },
        h(
          "div",
          { class: "who" },
          m.role === "user" ? tx("Visitor") : m.author ? m.author.name : tx("Assistant"),
          m.feedback ? [" ", h("span", { class: `badge ${m.feedback === "up" ? "ok" : "bad"}`, text: m.feedback === "up" ? tx("helpful") : tx("not helpful") })] : null,
          m.status !== "complete" ? [" ", h("span", { class: "badge warn", text: MESSAGE_STATUS[m.status] ?? m.status })] : null,
          traceButton(traces.get(m.id)),
          correctButton(page.items, i, c.assistantId),
        ),
        h("div", { class: "body", text: m.content }),
        attachmentThumbs(c.id, m),
        m.citations.length ? h("div", { class: "small muted", text: tx("Sources: {0}", m.citations.map((x) => `[${x.index}] ${x.title}`).join(" · ")) }) : null,
      ),
    ),
  );
}

/** Images and files a visitor attached, fetched with the admin key (an <img src> or a plain link cannot send it). */
export function attachmentThumbs(conversationId, m) {
  if (!m.attachments?.length) return null;
  const row = h("div", { class: "thumbs" });
  const fetchBlob = (a) =>
    fetch(`/v1/admin/conversations/${encodeURIComponent(conversationId)}/attachments/${encodeURIComponent(a.id)}`, { headers: { authorization: `Bearer ${getKey()}` } })
      .then((r) => (r.ok ? r.blob() : Promise.reject(new Error(`HTTP ${r.status}`))));
  for (const a of m.attachments) {
    if (!a.mediaType.startsWith("image/")) {
      // A file: its name and size; clicking downloads it.
      const btn = h("button", { class: "thumb-file", type: "button", title: tx("Download {0}", a.name || "file") }, h("b", { text: a.name || tx("File") }), h("span", { class: "small muted", text: ` ${Math.max(1, Math.round(a.size / 1024))} KB` }));
      btn.onclick = () =>
        fetchBlob(a)
          .then((b) => {
            const url = URL.createObjectURL(b);
            const link = h("a", { href: url, download: a.name || "file" });
            link.click();
            setTimeout(() => URL.revokeObjectURL(url), 10_000);
          })
          .catch(() => btn.replaceChildren(h("span", { class: "small muted", text: tx("file unavailable") })));
      row.append(btn);
      continue;
    }
    const img = h("img", { alt: a.name || tx("Attached image"), title: a.name || "" });
    const btn = h("button", { class: "thumb", type: "button", "aria-label": tx("Open {0}", a.name || "image") }, img);
    row.append(btn);
    fetchBlob(a)
      .then((b) => {
        const url = URL.createObjectURL(b);
        img.src = url;
        btn.onclick = () => modal(a.name || tx("Attached image"), h("img", { src: url, alt: a.name || tx("Attached image"), style: "max-width:100%;height:auto" }), { wide: true });
      })
      .catch(() => btn.replaceChildren(h("span", { class: "small muted", text: tx("image unavailable") })));
  }
  return row;
}

/** Traces of a conversation's answers, by answer message id. */
export async function runTraces(conversationId) {
  const r = await api("GET", `/conversations/${conversationId}/runs`).catch(() => ({ items: [] }));
  return new Map(r.items.filter((t) => t.answerMessageId).map((t) => [t.answerMessageId, t]));
}

export function traceButton(t) {
  return t ? h("button", { class: "btn small", style: "margin-left:8px;padding:2px 8px", type: "button", text: tx("Details"), onclick: () => traceDialog(t) }) : null;
}

const ms = (n) => (n === null || n === undefined ? "—" : n < 1000 ? `${n} ms` : `${(n / 1000).toFixed(1)} s`);

/** How one answer was produced: model, timings, tokens, passages, tools and the event timeline. */
function traceDialog(t) {
  const stat = (k, v) => h("div", { class: "card stat" }, h("div", { class: "v", style: "font-size:18px", text: v }), h("div", { class: "k", text: k }));
  const section = (title, content) => h("div", { style: "margin-top:16px" }, h("h3", { style: "margin:0 0 6px", text: title }), content);
  modal(
    tx("Answer details"),
    h(
      "div",
      {},
      h(
        "div",
        { class: "grid" },
        stat(tx("Total time"), ms(t.durationMs)),
        stat(tx("First word"), ms(t.firstTokenMs)),
        stat(tx("Tokens in / out"), `${t.usage.inputTokens} / ${t.usage.outputTokens}`),
        stat(tx("Model"), t.deploymentId ? `${t.modelAlias} → ${t.deploymentId}` : t.modelAlias),
        stat(tx("Assistant version"), `v${t.assistantVersion}`),
      ),
      t.error ? notice(`${t.error.code}: ${t.error.message ?? ""}`, true) : "",
      t.guardrail ? notice(tx("Stopped by a guardrail: {0}{1}", GUARDRAIL_LABELS[t.guardrail.kind] ?? t.guardrail.kind, t.guardrail.detail ? ` (${t.guardrail.detail})` : "")) : "",
      t.handoff ? notice(tx("Handed off to a person.")) : "",
      section(
        tx("Knowledge used"),
        h(
          "div",
          {},
          t.retrievalQuery ? h("p", { class: "small muted" }, tx("Searched for "), h("code", { text: t.retrievalQuery })) : "",
          t.sources.length
            ? h("ol", { class: "small" }, t.sources.map((x) => h("li", {}, h("strong", { text: x.title }), x.url ? h("div", {}, h("a", { href: x.url, target: "_blank", rel: "noopener", text: x.url })) : "", h("div", { class: "muted", text: x.snippet }))))
            : h("p", { class: "muted small", text: tx("No passages were given to the model.") }),
        ),
      ),
      section(
        tx("Tools"),
        t.tools.length
          ? h(
              "table",
              {},
              h("thead", {}, h("tr", {}, [tx("Tool"), tx("Kind"), tx("Started"), tx("Took"), tx("Result")].map((x) => h("th", { text: x })))),
              h(
                "tbody",
                {},
                t.tools.map((x) =>
                  h(
                    "tr",
                    {},
                    h("td", {}, x.title ?? x.name, h("div", { class: "muted small mono", text: x.name })),
                    h("td", { class: "small", text: { server: tx("ran on the server"), confirmation: tx("asked the visitor"), client: tx("ran in the page") }[x.kind] }),
                    h("td", { class: "small", text: `+${ms(x.startedMs)}` }),
                    h("td", { class: "small", text: ms(x.durationMs) }),
                    h("td", {}, x.isError === null ? h("span", { class: "badge warn", text: tx("no result") }) : h("span", { class: `badge ${x.isError ? "bad" : "ok"}`, text: x.isError ? tx("failed") : tx("ok") })),
                  ),
                ),
              ),
            )
          : h("p", { class: "muted small", text: tx("No tools were called.") }),
      ),
      section(
        tx("Timeline"),
        h(
          "table",
          { class: "small" },
          h("tbody", {}, t.timeline.map((e) => h("tr", {}, h("td", { class: "mono", style: "width:90px", text: `+${ms(e.atMs)}` }), h("td", { class: "mono", text: e.type })))),
        ),
      ),
      h("p", { class: "muted small", text: tx("{0} text chunks streamed · run {1}", t.deltaCount, t.runId) }),
    ),
    { wide: true },
  );
}

async function download(path, filename) {
  const res = await fetch(`/v1/admin${path}`, { headers: { authorization: `Bearer ${getKey()}` } });
  if (!res.ok) return showError(tx("Export failed (HTTP {0})", res.status));
  const url = URL.createObjectURL(await res.blob());
  const a = h("a", { href: url, download: filename });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

