import { allowed } from "../lib/auth.js";
import { LANG, tx } from "../lib/i18n.js";
import { api, busy, confirmAction, errorText, fmtDate, fmtDuration, fmtElapsed, fmtNumber, getKey, h, headRow, maskedText, modal, notice, safely, showError } from "../lib/ui.js";
import { correctButton, csvFile, handedOver, offeredPerson } from "./answers.js";
import { saveFile } from "./evals.js";
import { GUARDRAIL_LABELS } from "./insights.js";

/** Visitor kinds and answer states as the API names them. */
const SUBJECT_KINDS = { user: tx("signed in"), anonymous: tx("anonymous") };
const MESSAGE_STATUS = { streaming: tx("in progress"), failed: tx("error"), cancelled: tx("stopped") };
/** An answer's (or a run's) state; one stopped by a pause of the widget (its run's code) says so, apart from one the visitor stopped. */
const answerState = (status, t) => (status === "cancelled" && t?.error?.code === "widget_paused" ? tx("stopped by the pause") : (MESSAGE_STATUS[status] ?? status));

/** How the latest request for a person ended without one (1.0.47), in words; null otherwise. */
export const endedText = (c) => ({ expired: tx("Nobody joined in time"), cancelled: tx("Cancelled by the visitor") })[c.handoffEnded] ?? null;
/** The badge of a request: a warning, but for one the visitor cancelled (their own choice, nothing to catch up on). */
export const endedBadge = (c) => (c.handoffEnded === "cancelled" ? "badge" : "badge warn");

/** How long the visitor waited for the latest request that ended (1.0.47); null while waiting or when not known. */
export const waitedText = (c) =>
  typeof c.handoffWaitedSeconds === "number" ? tx("waited {0}", c.handoffWaitedSeconds < 60 ? tx("less than a minute") : fmtElapsed(c.handoffWaitedSeconds * 1000)) : null;

/**
 * Since when a request has waited: while the visitor waits with a limit, since they asked (1.0.47, also when they asked
 * again after a hand-back); else since it is in the queue (the request, or the last hand-back: handed back, it waits for
 * the team, not the visitor).
 */
export const waitedSince = (c) => (!c.handoffEnded && c.handoffExpiresAt && c.handoffAskedAt) || c.waitingSince;

/** The wait of the latest request in words (1.0.47): how long so far and when it ends, else how it ended and how long it took. */
export function waitState(c) {
  if (c.waitingSince && c.mode !== "human") {
    const ends = c.handoffExpiresAt ? tx("ends at {0} if nobody joins", new Date(c.handoffExpiresAt).toLocaleTimeString(LANG, { hour: "2-digit", minute: "2-digit" })) : null;
    return [tx("waiting for {0}", fmtElapsed(Date.now() - Date.parse(waitedSince(c)))), ends].filter(Boolean).join(" · ");
  }
  return [endedText(c), waitedText(c)].filter(Boolean).join(" · ");
}
/** Periods of the "Last activity" filter, in days (1 = since midnight). */
const PERIODS = () => [["", tx("Any time")], ["1", tx("Today")], ["7", tx("Last 7 days")], ["30", tx("Last 30 days")]];
const DAY = 86_400_000;

export async function conversations(main) {
  // Read-only roles get no buttons that would be refused.
  const canDelete = allowed("conversations:delete");
  const table = h("tbody");
  const more = h("button", { class: "btn", type: "button", text: tx("Load more"), hidden: true });
  let cursor = null;
  /** Conversations on screen, each with its table row (a deleted one's row is no longer connected). */
  const loaded = [];
  // Searches the conversations loaded so far: the API has no search.
  const search = h("input", { type: "search", placeholder: tx("Search titles and visitors"), "aria-label": tx("Search titles and visitors"), oninput: () => filter() });
  const period = h("select", { "aria-label": tx("Last activity"), onchange: () => filter() }, PERIODS().map(([v, t]) => h("option", { value: v, text: t })));
  const status = h("span", { class: "small muted", "aria-live": "polite" });
  const emptyCell = h("td", { colspan: 5, class: "muted" });
  const empty = h("tr", {}, emptyCell);
  const filter = () => {
    const q = search.value.trim().toLowerCase();
    const days = Number(period.value);
    const since = days === 1 ? new Date().setHours(0, 0, 0, 0) : days ? Date.now() - days * DAY : 0;
    const rows = loaded.filter((x) => x.row.isConnected);
    let shown = 0;
    for (const { c, row } of rows) {
      const text = `${c.title ? maskedText(c.title) : ""}\n${c.subjectId}`.toLowerCase();
      row.hidden = !((!q || text.includes(q)) && (!since || Date.parse(c.updatedAt) >= since));
      if (!row.hidden) shown++;
    }
    empty.hidden = shown > 0;
    emptyCell.textContent = rows.length ? tx("No conversation matches.") : tx("No conversations yet.");
    status.textContent = !q && !days
      ? ""
      : `${tx("{0} of {1} loaded conversations.", fmtNumber(shown), fmtNumber(rows.length))}${cursor ? ` ${tx("Use Load more to search older ones.")}` : ""}`;
  };
  const row = (c) =>
    h(
      "tr",
      {},
      h(
        "td",
        { "data-label": tx("Conversation") },
        h("button", { class: "btn cell-btn", type: "button", title: c.title ? maskedText(c.title).slice(0, 500) : undefined, onclick: () => transcript(c) }, h("span", { class: "clamp", dir: "auto", text: c.title ? maskedText(c.title) : tx("(untitled)") })),
        c.handoffRequestedAt ? [" ", h("span", { class: endedBadge(c), text: endedText(c) ?? tx("Handoff requested") })] : null,
      ),
      h("td", { "data-label": tx("Visitor") }, h("span", { class: "badge", text: SUBJECT_KINDS[c.subjectKind] ?? c.subjectKind }), " ", h("span", { class: "small mono muted ellipsis", title: c.subjectId, dir: "ltr", text: c.subjectId })),
      h("td", { "data-label": tx("Messages"), text: fmtNumber(c.messageCount) }),
      h("td", { class: "small", "data-label": tx("Last activity"), text: fmtDate(c.updatedAt) }),
      h(
        "td",
        { class: "row" },
        canDelete
          ? h("button", {
              class: "btn danger",
              type: "button",
              text: tx("Delete"),
              onclick: (e) => {
                const tr = e.currentTarget.closest("tr");
                return busy(e.currentTarget, async () => {
                  if (!(await confirmAction(tx("Delete this conversation permanently?"), tx("Delete")))) return;
                  try {
                    await api("DELETE", `/conversations/${c.id}`);
                    tr.remove();
                    filter();
                  } catch (err) {
                    showError(errorText(err));
                  }
                });
              },
            })
          : null,
      ),
    );
  const load = async () => {
    const page = await api("GET", `/conversations?limit=50${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    for (const c of page.items) {
      const tr = row(c);
      loaded.push({ c, row: tr });
      table.append(tr);
    }
    cursor = page.nextCursor;
    more.hidden = !cursor;
    filter();
  };
  more.onclick = safely(load);
  const exportBusy = (fn) => (e) => busy(e.currentTarget, () => fn().catch((err) => showError(err.status !== undefined ? errorText(err) : err.message)));
  main.append(
    h(
      "div",
      { class: "row toolbar", style: "margin-bottom:12px" },
      search,
      period,
      status,
      allowed("conversations:export")
        ? [
            h("span", { style: "flex:1" }),
            h("button", { class: "btn", type: "button", text: tx("Export last 30 days (CSV)"), onclick: exportBusy(exportCsv) }),
            h("button", { class: "btn", type: "button", title: tx("One JSON object per line, with every message: for developers and data requests."), text: tx("Export last 30 days (NDJSON)"), onclick: exportBusy(() => download("/conversations/export?days=30", "conversations.ndjson")) }),
          ]
        : null,
    ),
    h(
      "div",
      { class: "card" },
      h("table", { class: "stacked" }, headRow([tx("Conversation"), tx("Visitor"), tx("Messages"), tx("Last activity"), ""]), table, h("tbody", {}, empty)),
      more,
    ),
  );
  await load();
}

async function transcript(c) {
  const body = h("div", {}, h("p", { class: "muted", text: tx("Loading…") }));
  modal(c.title ? maskedText(c.title) : tx("Conversation"), body, { wide: true });
  try {
    const [page, traces] = await Promise.all([api("GET", `/conversations/${c.id}/messages?limit=200`), runTraces(c.id, true)]);
    if (!page.items.length) return body.replaceChildren(h("p", { class: "muted", text: tx("This conversation has no messages.") }));
    const wait = waitState(c);
    body.replaceChildren(
      wait ? h("p", { class: "small muted", text: `${tx("Request for a person")}: ${wait}` }) : "",
      ...page.items.map((m, i) => {
        // An answer's trace; on a visitor's message, its question's when that ended without an answer.
        const t = traces.get(m.id);
        const state = m.status !== "complete" ? m.status : m.role === "user" && t ? t.status : null;
        return h(
          "div",
          { class: "msg" },
          h(
            "div",
            { class: "who" },
            m.role === "user" ? tx("Visitor") : m.author ? m.author.name : tx("Assistant"),
            m.feedback ? [" ", h("span", { class: `badge ${m.feedback === "up" ? "ok" : "bad"}`, text: m.feedback === "up" ? tx("helpful") : tx("not helpful") })] : null,
            state ? [" ", h("span", { class: "badge warn", text: answerState(state, t) })] : null,
            traceButton(t),
            correctButton(page.items, i, c.assistantId, t),
          ),
          messageBody(m, t),
          attachmentThumbs(c.id, m),
          m.citations.length ? h("div", { class: "small muted", text: tx("Sources: {0}", m.citations.map((x) => `[${x.index}] ${x.title}`).join(" · ")) }) : null,
        );
      }),
    );
  } catch (err) {
    body.replaceChildren(notice(errorText(err), true));
  }
}

/**
 * A message's text. An answer without text whose run handed the conversation to a person (the visitor saw only the
 * handoff message) says so, instead of an empty bubble; an offer of a person (1.0.47) says what the visitor was asked,
 * after the assistant's words if it wrote any.
 */
export function messageBody(m, trace) {
  if (handedOver(m, trace)) return h("div", { class: "body muted", text: tx("Handed off to a person.") });
  if (offeredPerson(m)) {
    const asked = h("div", { class: "muted", text: tx("Asked the visitor whether they want to talk to a person.") });
    return h("div", { class: "body", dir: "auto" }, m.content.trim() ? h("div", { text: maskedText(m.content) }) : null, asked);
  }
  return h("div", { class: "body", dir: "auto", text: maskedText(m.content) });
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

/**
 * Traces of a conversation's answers, by answer message id. With `questions`, also each run that ended without an answer
 * (stopped, by a pause or the visitor, or failed before one began, e.g. while it waited for a place), by its question's id.
 */
export async function runTraces(conversationId, questions = false) {
  const r = await api("GET", `/conversations/${conversationId}/runs`).catch(() => ({ items: [] }));
  const unanswered = (t) => questions && !t.answerMessageId && (t.status === "cancelled" || t.status === "failed");
  return new Map(r.items.filter((t) => t.answerMessageId || unanswered(t)).map((t) => [t.answerMessageId ?? t.questionMessageId, t]));
}

export function traceButton(t) {
  return t ? h("button", { class: "btn small", style: "margin-left:8px;padding:2px 8px", type: "button", text: tx("Details"), onclick: () => traceDialog(t) }) : null;
}

const ms = (n) => (n === null || n === undefined ? "—" : fmtDuration(n));

/**
 * The model that answered, as the server names it: its name with its service and connection below, the quotes-only
 * mode by its meaning, one no longer configured as such with its id below; none where no model answered.
 */
function modelValue(t) {
  if (!t.deploymentId) return ["—"];
  const m = t.model ?? { name: t.deploymentId, provider: null, connection: null, kind: "other" };
  if (m.kind === "extractive") return [tx("Quotes only")];
  if (m.kind === "other") return [tx("No longer configured"), h("div", { class: "small muted mono", dir: "ltr", text: t.deploymentId })];
  const where = [m.provider, m.connection].filter(Boolean).join(" · ");
  return [m.name, where ? h("div", { class: "small muted", dir: "auto", text: where }) : null];
}

/** How one answer was produced: model, timings, tokens, passages, tools and the event timeline. */
function traceDialog(t) {
  // Values start under their labels, so they line up when one card holds more (a second line, a detail).
  const stat = (k, [v, detail] = [], title = undefined) =>
    h("div", { class: "card stat kpi", title }, h("div", {}, h("div", { class: "v", style: "font-size:18px", text: v }), detail), h("div", { class: "k", text: k }));
  const section = (title, content) => h("div", { style: "margin-top:16px" }, h("h3", { style: "margin:0 0 6px", text: title }), content);
  modal(
    tx("Answer details"),
    h(
      "div",
      {},
      h(
        "div",
        { class: "grid" },
        stat(tx("Total time"), [ms(t.durationMs)]),
        stat(tx("First word"), [ms(t.firstTokenMs)]),
        stat(tx("Tokens in / out"), [`${fmtNumber(t.usage.inputTokens)} / ${fmtNumber(t.usage.outputTokens)}`]),
        // The alias and the deployment's id, for whoever needs them.
        stat(tx("Model"), modelValue(t), t.deploymentId ? `${t.modelAlias} → ${t.deploymentId}` : t.modelAlias),
        stat(tx("Assistant version"), [`v${t.assistantVersion}`]),
      ),
      // A pause is an administrator's act, not an error; nor is a stop (the visitor's, or a person on the team taking over).
      t.error?.code === "widget_paused"
        ? notice(tx("Stopped because the widget was paused: after the pause no AI model was asked and no tool was run."))
        : t.status === "cancelled" && (!t.error || t.error.code === "cancelled")
          ? notice(tx("Stopped by the visitor, or because a person on the team took over the conversation."))
          : t.error
            ? notice(`${t.error.code}: ${t.error.message ?? ""}`, true)
            : "",
      t.guardrail ? notice(tx("Stopped by a guardrail: {0}{1}", GUARDRAIL_LABELS[t.guardrail.kind] ?? t.guardrail.kind, t.guardrail.detail ? ` (${t.guardrail.detail})` : "")) : "",
      t.handoff ? notice(tx("Handed off to a person.")) : "",
      t.handoffProposed ? notice(tx("Asked the visitor whether they want to talk to a person: nothing reached the team before their Yes.")) : "",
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
      h("p", { class: "muted small", text: tx("{0} text chunks streamed · run {1}", fmtNumber(t.deltaCount), t.runId) }),
    ),
    { wide: true },
  );
}

/** An export from the server; a failure is thrown with a message for the person. */
async function fetchExport(path) {
  const res = await fetch(`/v1/admin${path}`, { headers: { authorization: `Bearer ${getKey()}` } }).catch(() => {
    throw new Error(tx("The server cannot be reached. Check the connection and try again."));
  });
  if (!res.ok) throw new Error(tx("Export failed (HTTP {0})", res.status));
  return res;
}

async function download(path, filename) {
  const blob = await (await fetchExport(path)).blob();
  const url = URL.createObjectURL(blob);
  const a = h("a", { href: url, download: filename });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

/** The last 30 days as a spreadsheet: one row per message, masked personal data in words. */
async function exportCsv() {
  const text = await (await fetchExport("/conversations/export?days=30")).text();
  const rows = [[tx("Conversation"), tx("Visitor"), tx("When"), tx("Written by"), tx("Message"), tx("Rating"), tx("Comment")]];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const c = JSON.parse(line);
    const title = c.title ? maskedText(c.title) : tx("(untitled)");
    for (const m of c.messages ?? []) {
      const rating = m.feedback === "up" ? tx("helpful") : m.feedback === "down" ? tx("not helpful") : "";
      // A person of the team by name (as in the conversation), the assistant otherwise.
      const by = m.role === "user" ? tx("Visitor") : m.author?.name ? tx("{0} (team)", m.author.name) : tx("Assistant");
      rows.push([title, c.subjectId, fmtDate(m.createdAt), by, maskedText(m.content), rating, m.feedbackComment ?? ""]);
    }
  }
  saveFile(`conversations-${new Date().toISOString().slice(0, 10)}.csv`, csvFile(rows), "text/csv;charset=utf-8");
}
