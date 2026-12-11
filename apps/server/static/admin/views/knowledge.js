import { allowed } from "../lib/auth.js";
import { plural, tx } from "../lib/i18n.js";
import { accessLabel, address, api, asMessage, busy, busySubmit, confirmAction, csv, errorNotice, field, fmtBytes, fmtDate, fmtNumber, guardUnsaved, h, headRow, modal, notice, parseJson, present, safely, technicalDetails } from "../lib/ui.js";
import { refreshLater, route } from "../lib/nav.js";
import { sentences } from "../lib/readiness.js";
import { answersDialog } from "./answers.js";
import { outboundProblem } from "./webhooks.js";

export async function knowledge(main) {
  const list = await api("GET", "/sources");
  const badge = (src) => {
    const s = src.status;
    // Synced, but it kept what it did not reach: amber, as Overview says (the line under it says why and what to do).
    const held = s === "succeeded" ? (src.shorterList ? tx("list to accept") : readInPart(src) ? tx("updated in part") : null) : null;
    if (held) return h("span", { class: "badge warn", text: held });
    return h("span", { class: `badge ${s === "succeeded" ? "ok" : s === "failed" ? "bad" : s === "idle" ? "" : "warn"}`, text: SOURCE_STATUS[s] ?? s });
  };
  main.append(...present(
    canEdit() ? h("div", { class: "row", style: "margin-bottom:12px" }, h("button", { class: "btn primary", type: "button", onclick: () => sourceForm(() => route()), text: tx("Add knowledge") })) : null,
    h(
      "div",
      { class: "card" },
      list.length
        ? h(
            "table",
            { class: "stacked" },
            headRow(tx("Source"), tx("Access"), tx("Status"), tx("Documents"), tx("Last update"), ""),
            h(
              "tbody",
              {},
              list.map((s) =>
                h(
                  "tr",
                  {},
                  h(
                    "td",
                    { "data-label": tx("Source") },
                    h("strong", { dir: "auto", text: s.name }),
                    h("div", { class: "muted small" }, s.url ? address(`${SOURCE_TYPES[s.type] ?? s.type}: ${s.url}`) : (SOURCE_TYPES[s.type] ?? s.type)),
                    s.syncIntervalHours ? h("div", { class: "muted small", text: plural(s.syncIntervalHours, tx("Re-syncs every hour"), tx("Re-syncs every {0} hours", s.syncIntervalHours)) }) : null,
                    readsWithHeaders(s) && !canEditApi() ? h("div", { class: "muted small", text: tx("Only the Owner and Admin roles can change it.") }) : null,
                    (s.config ?? s.feed)?.headersUnreadable ? h("div", { class: "small bad", text: tx("Headers not readable: enter them again.") }) : null,
                  ),
                  h("td", { "data-label": tx("Access") }, s.access.map((a) => h("span", { class: "badge", text: accessLabel(a) }))),
                  h("td", { "data-label": tx("Status") }, badge(s), s.lastError ? h("div", { class: "small muted" }, technicalDetails(s.lastError)) : null, syncNotes(s), shorterList(s)),
                  h(
                    "td",
                    { "data-label": tx("Documents") },
                    fmtNumber(s.documentCount),
                    // A feed's items are suggested questions, not documents.
                    s.type === "suggestions" ? h("div", { class: "muted small", text: tx("suggested questions") }) : null,
                  ),
                  h("td", { class: "small", "data-label": tx("Last update"), text: fmtDate(s.lastIngestedAt) }),
                  h(
                    "td",
                    { class: "row" },
                    s.type === "answers"
                      ? h("button", { class: "btn", type: "button", onclick: () => answersDialog(s), text: tx("Answers") })
                      : s.type === "suggestions"
                        ? null
                        : h("button", { class: "btn", type: "button", onclick: () => documentsDialog(s), text: tx("Documents") }),
                    s.type === "manual" && canEdit() ? h("button", { class: "btn", type: "button", onclick: () => uploadDialog(s), text: tx("Upload files") }) : null,
                    !canEdit() || (readsWithHeaders(s) && !canEditApi()) ? null : h("button", { class: "btn", type: "button", onclick: () => sourceEdit(s), text: tx("Edit") }),
                    !isPushed(s) && canEdit()
                      ? h("button", {
                          class: "btn",
                          type: "button",
                          text: tx("Sync"),
                          disabled: s.status === "queued" || s.status === "running",
                          onclick: safely(async () => {
                            await api("POST", `/sources/${s.id}/sync`);
                            route();
                          }),
                        })
                      : null,
                    canEdit()
                      ? h("button", {
                          class: "btn danger",
                          type: "button",
                          text: tx("Delete"),
                          onclick: safely(async () => {
                            if (!(await confirmAction(tx("Delete \"{0}\" and all its documents?", s.name), tx("Delete")))) return;
                            await api("DELETE", `/sources/${s.id}`);
                            route();
                          }),
                        })
                      : null,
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

/**
 * Why the last sync of a crawled source read it only in part, and what to do (the source's `syncNotes`, and
 * Overview's health): `said` and `todo`, for a code, the source's type and the note's figures (`limit`, `url`).
 * `goneRemoved`: the read removed pages found gone (`gone_removed`), so the reasons say that nothing else went.
 */
export function partialRead(code, type, params = {}, goneRemoved = false) {
  const n = fmtNumber(params.limit);
  if (code === "gone_removed") {
    return {
      said: plural(
        params.count,
        tx("1 page found gone was removed (it no longer exists, or now asks for a sign-in)."),
        tx("{0} pages found gone were removed (they no longer exist, or now ask for a sign-in).", fmtNumber(params.count)),
      ),
    };
  }
  if (code === "sitemap_unread") {
    return {
      said: goneRemoved ? tx("A sitemap the site lists could not be read: nothing else was removed.") : tx("A sitemap the site lists could not be read: nothing was removed."),
      todo: tx("Sync again later; if it keeps failing, ask whoever runs the site to fix the sitemap."),
      url: params.url,
    };
  }
  if (code === "sitemap_files") {
    return {
      said: goneRemoved
        ? tx("The sitemap index lists more sitemap files than one sync reads ({0}): nothing else was removed.", n)
        : tx("The sitemap index lists more sitemap files than one sync reads ({0}): nothing was removed.", n),
      todo: tx("Add the sitemap files you need as sources of their own."),
    };
  }
  if (code === "pages_unread") {
    const count = fmtNumber(params.count);
    return {
      said: goneRemoved
        ? plural(
            params.count,
            tx("A page could not be read, so the pages linked only from it were not reached: nothing else was removed."),
            tx("{0} pages could not be read, so the pages linked only from them were not reached: nothing else was removed.", count),
          )
        : plural(
            params.count,
            tx("A page could not be read, so the pages linked only from it were not reached: nothing was removed."),
            tx("{0} pages could not be read, so the pages linked only from them were not reached: nothing was removed.", count),
          ),
      todo: tx("Sync again later; if it keeps happening, ask whoever runs the site why some pages do not open."),
    };
  }
  if (code === "start_unread") {
    return {
      said: goneRemoved ? tx("The start page could not be read: nothing else was removed.") : tx("The start page could not be read: nothing was removed."),
      todo: tx("Check the start address (Edit); if the site moved the page, enter its new address."),
      url: params.url,
    };
  }
  if (code === "pages_cut") {
    // On a website whose links are followed, the pages linked only from the rest of the page were not reached, and stay.
    // `url`: the (first) page read in part; with more than one, said to be one of them.
    const count = fmtNumber(params.count);
    const urlLabel = params.count > 1 ? tx("One of them:") : null;
    const todo = plural(
      params.count,
      tx("If the rest is needed, ask whoever runs the site to split the page."),
      tx("If the rest is needed, ask whoever runs the site to split the pages."),
    );
    if (!params.linked) {
      return {
        said: plural(
          params.count,
          tx("A page is too large to read whole: only its beginning is in the knowledge."),
          tx("{0} pages are too large to read whole: only their beginning is in the knowledge.", count),
        ),
        todo,
        url: params.url,
        urlLabel,
      };
    }
    return {
      said: goneRemoved
        ? plural(
            params.count,
            tx("A page is too large to read whole: only its beginning is in the knowledge. The pages linked only from the rest of it were not reached, so nothing else was removed."),
            tx("{0} pages are too large to read whole: only their beginning is in the knowledge. The pages linked only from the rest of them were not reached, so nothing else was removed.", count),
          )
        : plural(
            params.count,
            tx("A page is too large to read whole: only its beginning is in the knowledge. The pages linked only from the rest of it were not reached, so nothing was removed."),
            tx("{0} pages are too large to read whole: only their beginning is in the knowledge. The pages linked only from the rest of them were not reached, so nothing was removed.", count),
          ),
      todo,
      url: params.url,
      urlLabel,
    };
  }
  if (code !== "page_limit") return null;
  if (type === "api") return { said: tx("The last sync stopped at the item limit ({0}) with more items listed: nothing was removed.", n), todo: tx("Raise Max items.") };
  if (type === "website") {
    return {
      said: goneRemoved
        ? tx("The last sync stopped at the page limit ({0}) with more pages found: nothing else was removed.", n)
        : tx("The last sync stopped at the page limit ({0}) with more pages found: nothing was removed.", n),
      todo: tx("Raise Max pages or narrow the start address."),
    };
  }
  return {
    said: goneRemoved
      ? tx("The last sync stopped at the page limit ({0}) with more pages listed: nothing else was removed.", n)
      : tx("The last sync stopped at the page limit ({0}) with more pages listed: nothing was removed.", n),
    todo: tx("Raise Max pages."),
  };
}

/** The last sync read the source only in part: a reason other than the pages found gone it removed (as Overview counts). */
const readInPart = (s) => (s.syncNotes ?? []).some((n) => n.code !== "gone_removed");

/** A label before an address, if any; a full-width colon (Chinese) carries its own space. */
const addressLabel = (label) => (label ? `${label}${label.endsWith("：") ? "" : " "}` : null);

/** Under the status of a source its last sync read only in part: why, in plain words, and what to do (and which sitemap). */
function syncNotes(s) {
  const notes = s.syncNotes ?? [];
  const goneRemoved = notes.some((n) => n.code === "gone_removed");
  const lines = notes.map((n) => partialRead(n.code, s.type, n.params, goneRemoved)).filter(Boolean);
  return lines.length
    ? h("div", { class: "status-line" }, lines.map((l) => h("div", { class: "small" }, sentences(l.said, l.todo), l.url ? h("div", { class: "muted" }, addressLabel(l.urlLabel), address(l.url)) : null)))
    : null;
}

/** The words of a refused list, by what the server says lists it (`listedBy`): an API's items, a sitemap's or llms.txt's pages. */
export function listWords(l) {
  const n = (v) => fmtNumber(v);
  if (l.listedBy === "llms_txt") {
    return {
      // Measured against the documents the source holds (`held`), or the pages of its last complete sync.
      lists: (l) =>
        l.held
          ? plural(l.items, tx("llms.txt lists 1 page; the source holds {0} documents: nothing was removed.", n(l.lastComplete)), tx("llms.txt lists {0} pages; the source holds {1} documents: nothing was removed.", n(l.items), n(l.lastComplete)))
          : plural(l.items, tx("llms.txt lists 1 of {0} pages: nothing was removed.", n(l.lastComplete)), tx("llms.txt lists {0} of {1} pages: nothing was removed.", n(l.items), n(l.lastComplete))),
      none: (l) =>
        l.held
          ? plural(l.lastComplete, tx("llms.txt no longer lists any page; the source holds 1 document: nothing was removed."), tx("llms.txt no longer lists any page; the source holds {0} documents: nothing was removed.", n(l.lastComplete)))
          : plural(l.lastComplete, tx("llms.txt no longer lists any page (there was 1): nothing was removed."), tx("llms.txt no longer lists any page (there were {0}): nothing was removed.", n(l.lastComplete))),
      now: (l) =>
        l.held
          ? plural(l.items, tx("llms.txt now lists 1 page; the source holds {0} documents. The next sync removes the documents it no longer lists.", n(l.lastComplete)), tx("llms.txt now lists {0} pages; the source holds {1} documents. The next sync removes the documents it no longer lists.", n(l.items), n(l.lastComplete)))
          : plural(l.items, tx("llms.txt now lists 1 page; its last complete sync listed {0}. The next sync removes the documents it no longer lists.", n(l.lastComplete)), tx("llms.txt now lists {0} pages; its last complete sync listed {1}. The next sync removes the documents it no longer lists.", n(l.items), n(l.lastComplete))),
      nowNone: (l) =>
        l.held
          ? plural(l.lastComplete, tx("llms.txt now lists no pages; the source holds 1 document. The next sync removes every document of this source."), tx("llms.txt now lists no pages; the source holds {0} documents. The next sync removes every document of this source.", n(l.lastComplete)))
          : tx("llms.txt now lists no pages; its last complete sync listed {0}. The next sync removes every document of this source.", n(l.lastComplete)),
      why: () => tx("Accept it only if the site really lists fewer pages now, for example after old pages were taken down on purpose."),
      exactly: () => tx("Exactly these documents are removed, or none: none if by then the sync would remove different ones, or cannot read the whole list."),
    };
  }
  if (l.listedBy === "sitemap") {
    return {
      // Measured against the documents the source holds (`held`), or the pages of its last complete sync.
      lists: (l) =>
        l.held
          ? plural(l.items, tx("The sitemap lists 1 page; the source holds {0} documents: nothing was removed.", n(l.lastComplete)), tx("The sitemap lists {0} pages; the source holds {1} documents: nothing was removed.", n(l.items), n(l.lastComplete)))
          : plural(l.items, tx("The sitemap lists 1 of {0} pages: nothing was removed.", n(l.lastComplete)), tx("The sitemap lists {0} of {1} pages: nothing was removed.", n(l.items), n(l.lastComplete))),
      none: (l) =>
        l.held
          ? plural(l.lastComplete, tx("The sitemap no longer lists any page; the source holds 1 document: nothing was removed."), tx("The sitemap no longer lists any page; the source holds {0} documents: nothing was removed.", n(l.lastComplete)))
          : plural(l.lastComplete, tx("The sitemap no longer lists any page (there was 1): nothing was removed."), tx("The sitemap no longer lists any page (there were {0}): nothing was removed.", n(l.lastComplete))),
      now: (l) =>
        l.held
          ? plural(l.items, tx("The sitemap now lists 1 page; the source holds {0} documents. The next sync removes the documents it no longer lists.", n(l.lastComplete)), tx("The sitemap now lists {0} pages; the source holds {1} documents. The next sync removes the documents it no longer lists.", n(l.items), n(l.lastComplete)))
          : plural(l.items, tx("The sitemap now lists 1 page; its last complete sync listed {0}. The next sync removes the documents it no longer lists.", n(l.lastComplete)), tx("The sitemap now lists {0} pages; its last complete sync listed {1}. The next sync removes the documents it no longer lists.", n(l.items), n(l.lastComplete))),
      nowNone: (l) =>
        l.held
          ? plural(l.lastComplete, tx("The sitemap now lists no pages; the source holds 1 document. The next sync removes every document of this source."), tx("The sitemap now lists no pages; the source holds {0} documents. The next sync removes every document of this source.", n(l.lastComplete)))
          : tx("The sitemap now lists no pages; its last complete sync listed {0}. The next sync removes every document of this source.", n(l.lastComplete)),
      why: () => tx("Accept it only if the site really lists fewer pages now, for example after old pages were taken down on purpose."),
      exactly: () => tx("Exactly these documents are removed, or none: none if by then the sync would remove different ones, or cannot read the whole list."),
    };
  }
  // Measured against the documents the source holds (`held`), or the items of its last complete sync.
  return {
    lists: (l) =>
      l.held
        ? plural(l.items, tx("The API lists 1 item; the source holds {0} documents: nothing was removed.", n(l.lastComplete)), tx("The API lists {0} items; the source holds {1} documents: nothing was removed.", n(l.items), n(l.lastComplete)))
        : plural(l.items, tx("The API lists 1 of {0} items: nothing was removed.", n(l.lastComplete)), tx("The API lists {0} of {1} items: nothing was removed.", n(l.items), n(l.lastComplete))),
    none: (l) =>
      l.held
        ? plural(l.lastComplete, tx("The API no longer lists any item; the source holds 1 document: nothing was removed."), tx("The API no longer lists any item; the source holds {0} documents: nothing was removed.", n(l.lastComplete)))
        : plural(l.lastComplete, tx("The API no longer lists any item (there was 1): nothing was removed."), tx("The API no longer lists any item (there were {0}): nothing was removed.", n(l.lastComplete))),
    now: (l) =>
      l.held
        ? plural(l.items, tx("The API now lists 1 item; the source holds {0} documents. The next sync removes the documents it no longer lists.", n(l.lastComplete)), tx("The API now lists {0} items; the source holds {1} documents. The next sync removes the documents it no longer lists.", n(l.items), n(l.lastComplete)))
        : plural(l.items, tx("The API now lists 1 item; its last complete sync listed {0}. The next sync removes the documents it no longer lists.", n(l.lastComplete)), tx("The API now lists {0} items; its last complete sync listed {1}. The next sync removes the documents it no longer lists.", n(l.items), n(l.lastComplete))),
    nowNone: (l) =>
      l.held
        ? plural(l.lastComplete, tx("The API now lists no items; the source holds 1 document. The next sync removes every document of this source."), tx("The API now lists no items; the source holds {0} documents. The next sync removes every document of this source.", n(l.lastComplete)))
        : tx("The API now lists no items; its last complete sync listed {0}. The next sync removes every document of this source.", n(l.lastComplete)),
    why: () => tx("Accept it only if the API really lists fewer items now, for example when data must be removed by law: on office holders after their mandate ends, or transparency data after its publication period."),
    exactly: () => tx("Exactly these documents are removed, or none: none if by then the sync would remove different ones, or cannot read the API in full."),
  };
}

/**
 * Under a list the last sync refused (much shorter, or empty): what it listed and what it was measured against
 * (the items of the last complete sync, or the documents the source holds), since the status alone reads as up to
 * date, and the action that accepts it, for those who may sync.
 */
function shorterList(s) {
  const l = s.shorterList;
  if (!l || s.status === "queued" || s.status === "running") return null;
  const w = listWords(l);
  const said = l.items ? w.lists(l) : w.none(l);
  return h(
    "div",
    { class: "status-line" },
    h("div", { class: "small", text: said }),
    canEdit() ? h("button", { class: "btn small status-line", type: "button", text: tx("Accept the shorter list"), onclick: () => acceptShorterList(s) }) : null,
  );
}

/** Ties each acceptance dialog to its headline (aria-describedby). */
let acceptDialogs = 0;

/**
 * Asks with the numbers the refused sync saw, then syncs once with that list accepted, by its id: that sync removes
 * exactly the documents counted here, or none (the server checks it). When another sync refused another list
 * meanwhile, or is under way, this acceptance is not sent: the dialog says so calmly and shows the list as it is now.
 * A sync under way may be someone else's accepted one, which removes these documents: it never says none were.
 */
function acceptShorterList(s) {
  let shown = s.shorterList;
  let reload = false;
  const id = `accept-list-${++acceptDialogs}`;
  const headline = h("p", { id });
  const details = h("div");
  const msg = h("div", { "aria-live": "polite" });
  const more = (n) => plural(n, tx("and 1 more"), tx("and {0} more", fmtNumber(n)));
  const show = (l) => {
    shown = l;
    const w = listWords(l);
    headline.textContent = l.items ? w.now(l) : w.nowNone(l);
    details.replaceChildren(
      h("p", { text: plural(l.toRemove, tx("1 document will be removed."), tx("{0} documents will be removed.", fmtNumber(l.toRemove))) }),
      l.titles.length ? h("ul", { class: "small" }, l.titles.map((t) => h("li", { dir: "auto", text: t })), l.toRemove > l.titles.length ? h("li", { class: "muted", text: more(l.toRemove - l.titles.length) }) : null) : "",
      h("p", { class: "small", text: w.why() }),
      h("p", { class: "small muted", text: w.exactly() }),
    );
  };
  const accept = async () => {
    try {
      // The list shown, by its id: when another sync refused another list since, or is under way, nothing is accepted (409).
      await api("POST", `/sources/${s.id}/sync`, { acceptShorterList: { id: shown.id } });
    } catch (err) {
      if (err?.status !== 409) return void msg.replaceChildren(errorNotice(err));
      reload = true;
      const now = await api("GET", `/sources/${s.id}`).catch(() => null);
      // Unread: the conflict itself, and the list is shown as it is now when this closes.
      if (!now) return void msg.replaceChildren(errorNotice(err));
      const running = err.details?.reason === "already_running" || now.status === "queued" || now.status === "running";
      if (!running && now.shorterList) {
        // Another list now: shown instead, to read before accepting it.
        show(now.shorterList);
        msg.replaceChildren(notice(tx("The list changed meanwhile: your acceptance was not sent. Check the new one.")));
        cancel.focus();
        return;
      }
      // Nothing to accept now: a sync under way decides again (it may carry someone else's acceptance), or no list is
      // refused any more (someone else's accepted sync may have removed it). A message now: its own title, one Close.
      headline.remove();
      details.remove();
      buttons.remove();
      dlg.setAttribute("aria-describedby", msg.id);
      msg.replaceChildren(
        notice(
          running
            ? tx("Your acceptance was not sent. If someone else accepted this list, the sync under way may remove the documents shown. Check the source when it has ended.")
            : tx("The list changed meanwhile: your acceptance was not sent. Close this window to see the source as it is now."),
        ),
      );
      asMessage(dlg, running ? tx("A sync is already under way") : tx("No list to accept"));
      return;
    }
    reload = true;
    dlg.close();
  };
  const cancel = h("button", { class: "btn", type: "button", text: tx("Cancel"), onclick: () => dlg.close() });
  const act = h("button", { class: "btn danger-solid", type: "button", text: tx("Accept and sync"), onclick: safely(accept) });
  const buttons = h("div", { class: "row end" }, cancel, act);
  msg.id = `${id}-msg`;
  show(shown);
  const dlg = modal(tx("Please confirm"), h("div", { class: "confirm" }, headline, details, msg, buttons));
  // Screen readers read the headline with the dialog's name when focus lands on Cancel, which has it (Enter does not act).
  dlg.setAttribute("aria-describedby", id);
  dlg.classList.add("narrow");
  // The list behind shows what happened (a sync queued, or the list as it is now).
  dlg.addEventListener("close", () => reload && route());
  cancel.focus();
}

/** Question topics: the latest analysis, and a button to run one for the selected period. */
export async function topicsCard(days) {
  const card = h("div", { class: "card", style: "margin-bottom:16px" });
  const draw = async () => {
    const { items } = await api("GET", "/insights/topics").catch(() => ({ items: [] }));
    const latest = items[0];
    const running = latest && (latest.status === "queued" || latest.status === "running");
    const start = h("button", {
      class: "btn primary",
      type: "button",
      disabled: running,
      text: running ? tx("Analyzing…") : tx("Analyze the last {0} days", days),
      onclick: safely(async () => {
        await api("POST", "/insights/topics", { days });
        await draw();
      }),
    });
    const done = items.find((r) => r.status === "completed");
    card.replaceChildren(
      // Starting an analysis needs knowledge:write; others see only that one is running.
      h("div", { class: "top" }, h("h2", { text: tx("Topics") }), allowed("knowledge:write") ? start : running ? h("span", { class: "muted small", text: tx("Analyzing…") }) : null),
      h("p", { class: "muted small", text: tx("Visitor questions grouped by what people need, with how each group went. Groups that go badly come first, with the article to write or fix.") }),
      done ? topicsTable(done) : h("p", { class: "muted", text: running ? tx("The first analysis is running…") : tx("No analysis yet.") }),
      ...(latest?.status === "failed" ? [h("div", { class: "notice error" }, tx("The last analysis failed."), technicalDetails(latest.error))] : []),
    );
    if (running) setTimeout(() => card.isConnected && draw(), 3000);
  };
  await draw();
  return card;
}

function topicsTable(r) {
  const pctOf = (x) => `${Math.round(x * 100)}%`;
  return h(
    "div",
    {},
    h("p", { class: "small muted", text: tx("{0} – {1} · {2} distinct questions · grouped {3}{4}", fmtDate(r.from), fmtDate(r.to), fmtNumber(r.questionCount), r.method === "model" ? tx("by the AI model") : tx("by shared words"), r.trigger === "schedule" ? tx(" · weekly digest") : "") }),
    r.summary?.leftOutQuestions
      ? h("p", {
          class: "small notice",
          role: "status",
          text: plural(
            r.summary.leftOutQuestions,
            tx("1 question was grouped by shared words only, with no suggestion: it comes from an assistant that keeps the data on your network, and no model there could analyse it."),
            tx("{0} questions were grouped by shared words only, with no suggestions: they come from assistants that keep the data on your network, and no model there could analyse them.", fmtNumber(r.summary.leftOutQuestions)),
          ),
        })
      : null,
    r.quotesWithheld && r.topics.some((t) => !t.name)
      ? h("p", { class: "small muted", text: tx("Names that may quote a visitor's question are not shown, nor the articles suggested from them.") })
      : null,
    r.topics.length
      ? h(
          "table",
          // On phones each topic becomes a card, each value under its column's name.
          { class: "stacked" },
          headRow(tx("Topic"), tx("Questions"), tx("Problems"), tx("Suggested article")),
          h(
            "tbody",
            {},
            r.topics.map((t, i) =>
              h(
                "tr",
                {},
                h(
                  "td",
                  { "data-label": tx("Topic") },
                  // No name for roles that cannot read conversations when the name is a visitor's question.
                  t.name ? h("strong", { dir: "auto", text: t.name }) : h("strong", { class: "muted", text: tx("Group {0}", i + 1) }),
                  // Left out for roles that cannot read conversations.
                  t.examples.length ? h("div", { class: "small muted", dir: "auto", text: t.examples.slice(0, 3).map((e) => `“${e}”`).join(" · ") }) : null,
                  t.relatedDocuments.length ? h("div", { class: "small", text: tx("Closest docs: {0}", t.relatedDocuments.map((d) => d.title).join(", ")) }) : null,
                ),
                h("td", { "data-label": tx("Questions"), text: fmtNumber(t.questions) }),
                h(
                  "td",
                  { "data-label": tx("Problems") },
                  h("span", { class: `badge ${t.problemRate >= 0.5 ? "bad" : t.problemRate > 0 ? "warn" : "ok"}`, text: pctOf(t.problemRate) }),
                  h("div", { class: "small muted", text: [t.unanswered && tx("{0} without an answer", t.unanswered), t.downvoted && tx("{0} rated down", t.downvoted), t.handoffs && tx("{0} to a person", t.handoffs)].filter(Boolean).join(", ") }),
                ),
                h(
                  "td",
                  { "data-label": tx("Suggested article") },
                  t.suggestion
                    ? h(
                        "div",
                        { dir: "auto" },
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
  const out = h("div", { style: "margin-top:12px", "aria-live": "polite" });
  const run = (e) =>
    busySubmit(e, async () => {
      if (!q.value.trim()) return;
      const chosen = assistants.find((a) => a.id === pick.value);
      // Without sources the assistant searches nothing: say so instead of "nothing found".
      if (chosen && Array.isArray(chosen.sourceIds) && !chosen.sourceIds.length) {
        out.replaceChildren(notice(tx("“{0}” has no knowledge sources, so it finds nothing. Choose its sources in Assistants (Knowledge).", chosen.name), true));
        return;
      }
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
                    { dir: "auto" },
                    /^https?:\/\//i.test(x.url ?? "") ? h("a", { href: x.url, target: "_blank", rel: "noopener noreferrer", text: x.title }) : h("strong", { text: x.title }),
                    h("div", { class: "small muted", text: x.snippet }),
                  ),
                ),
              )
            : h("p", { class: "muted", text: tx("Nothing found. Visitors asking this get no grounded answer: add or fix a document.") }),
        );
      } catch (err) {
        out.replaceChildren(errorNotice(err));
      }
    });
  return h(
    "div",
    { class: "card", style: "margin-top:16px" },
    h("h2", { text: tx("Test search") }),
    h("p", { class: "muted small", text: tx("The passages an assistant would read for a question (public knowledge plus the access groups you enter). Your website's developers can run the same search through the API.") }),
    h("form", { class: "row", onsubmit: run }, pick, q, groups, h("button", { class: "btn primary", type: "submit", text: tx("Search") })),
    out,
  );
}

/** Sources filled from the console or the API, never crawled. */
const isPushed = (s) => s.type === "manual" || s.type === "answers";
/** Adding, changing, syncing and deleting knowledge needs knowledge:write; read-only roles only look. */
const canEdit = () => allowed("knowledge:write");
/** API sources keep credentials and the server calls them: adding, changing and testing one needs config:write (sync and delete do not). */
const canEditApi = () => allowed("config:write");
/** Sources the server reads with stored request headers: API sources and feeds of suggested questions (same roles). */
const readsWithHeaders = (s) => s.type === "api" || s.type === "suggestions";
const SOURCE_STATUS = { idle: tx("ready"), queued: tx("queued"), running: tx("updating"), succeeded: tx("up to date"), failed: tx("update failed") };
const SOURCE_TYPES = {
  website: tx("Website (follow links)"),
  sitemap: tx("Sitemap or llms.txt"),
  url: tx("Single page"),
  api: tx("API (JSON)"),
  suggestions: tx("Suggested questions (feed)"),
  manual: tx("Manual / API push"),
  answers: tx("Verified answers"),
};
const ACCESS_HINT = () => tx("Comma-separated. public = everyone; users = anyone signed in; other tags = people whose sign-in lists them among their groups.");
const DESCRIPTION_HINT = () => tx("What this source holds, in a few words. Search uses it to tell your sources apart.");
/** What a source holds, in the admin's words (empty = none). */
const descriptionInput = (value) =>
  h("textarea", { name: "description", value: value ?? "", rows: 2, maxlength: 500, dir: "auto", placeholder: tx("e.g. Offices: opening hours, addresses, phone numbers and e-mail addresses") });

function sourceForm(done) {
  const f = {
    name: h("input", { name: "name", required: true, maxlength: 200, placeholder: tx("Help center") }),
    description: descriptionInput(null),
    type: h("select", { name: "type" }, Object.entries(SOURCE_TYPES).map(([value, text]) => h("option", { value, text, disabled: readsWithHeaders({ type: value }) && !canEditApi() }))),
    url: h("input", { name: "url", type: "url", maxlength: 2048, placeholder: "https://example.com/help/" }),
    access: h("input", { name: "access", value: "public" }),
    maxPages: h("input", { name: "maxPages", type: "number", min: 1, max: 5000, step: 1, value: "200" }),
    // New sites refresh daily, as the manual recommends; Sync now stays available.
    sync: syncSelect(24),
  };
  const msg = h("div");
  const urlField = field(tx("URL"), f.url, tx("Website: the start page; links are followed on the same site under its folder, respecting robots.txt. Sitemap: a sitemap.xml or llms.txt."));
  const pagesField = field(tx("Max pages"), f.maxPages);
  const syncField = field(tx("Keep in sync"), f.sync);
  const typeHint = h("p", { class: "muted small" });
  // Why the API type is unavailable, read with the type list.
  const apiNote = canEditApi()
    ? null
    : h(
        "p",
        { id: "source-api-note", class: "muted small", style: "margin:0" },
        tx("API (JSON) sources keep the credentials of another service, which the server then calls: only the Owner and Admin roles can add, change or test them."),
        " ",
        tx("The same holds for feeds of suggested questions, whose items every visitor sees."),
      );
  if (apiNote) f.type.setAttribute("aria-describedby", apiNote.id);
  const apiBox = apiSettings(null, () => f.url.value.trim());
  const feedBox = feedSettings(null, () => f.url.value.trim());
  const accessField = field(tx("Access tags"), f.access, ACCESS_HINT());
  const descriptionField = field(tx("Description"), f.description, DESCRIPTION_HINT());
  const PUSHED_HINTS = {
    manual: tx("Upload files or push documents through the API after adding the source."),
    answers: tx("Questions with the answer your team checked. Assistants follow them over other sources."),
    api: tx("The address of a JSON API (GET). Each item of the list it returns becomes a document; items removed from the API are removed here at the next sync."),
    suggestions: tx("The address of a JSON list of suggested questions, such as a portal's most searched pages. Its items are never searched: an assistant shows them under Suggested questions, Also show, when its sources answer them."),
  };
  // Crawl settings only for crawled sources.
  const showType = () => {
    const pushed = isPushed({ type: f.type.value });
    const isApi = f.type.value === "api";
    const isFeed = f.type.value === "suggestions";
    for (const el of [urlField, pagesField, syncField]) el.hidden = pushed;
    // A feed's items are public suggestions: no access tags, and no description for search.
    accessField.hidden = isFeed;
    descriptionField.hidden = isFeed;
    f.url.required = !pushed;
    f.url.placeholder = isApi ? "https://example.com/api/v1/news" : isFeed ? "https://example.com/api/content-feed/v1/ricerche_popolari" : "https://example.com/help/";
    urlField.querySelector(".hint").hidden = isApi || isFeed;
    pagesField.firstChild.textContent = isApi || isFeed ? tx("Max items") : tx("Max pages");
    // At most 100 items of a feed are read: the top of the list.
    f.maxPages.max = isFeed ? 100 : 5000;
    if (isFeed && Number(f.maxPages.value) > 100) f.maxPages.value = "100";
    // A feed read weekly would lose its items between reads: daily instead.
    const sync = isFeed && Number(f.sync.value) > FEED_MAX_SYNC_HOURS ? 24 : Number(f.sync.value);
    f.sync.replaceChildren(...syncOptions(sync, isFeed));
    f.sync.value = String(sync);
    apiBox.show(isApi);
    feedBox.show(isFeed);
    typeHint.textContent = PUSHED_HINTS[f.type.value] ?? "";
    typeHint.hidden = !pushed && !isApi && !isFeed;
  };
  f.type.addEventListener("change", showType);
  showType();
  const form = h(
    "form",
    {
      onsubmit: (e) =>
        busySubmit(e, async () => {
          const pushed = isPushed({ type: f.type.value });
          msg.replaceChildren();
          try {
            const created = await api("POST", "/sources", {
              name: f.name.value.trim(),
              description: f.description.value.trim() || null,
              type: f.type.value,
              url: pushed ? null : f.url.value.trim(),
              access: csv(f.access.value),
              maxPages: Number(f.maxPages.value),
              syncIntervalHours: pushed ? null : Number(f.sync.value) || null,
              ...(f.type.value === "api" ? { config: apiBox.value() } : {}),
              ...(f.type.value === "suggestions" ? { feed: feedBox.value() } : {}),
            });
            dlg.close();
            // A new answers source opens straight on its (empty) list of answers.
            if (created.type === "answers") answersDialog(created);
            else done();
          } catch (err) {
            msg.replaceChildren(errorNotice(err, form));
          }
        }),
    },
    h("div", { class: "two" }, field(tx("Name"), f.name), field(tx("Type"), f.type)),
    apiNote,
    typeHint,
    descriptionField,
    urlField,
    apiBox.el,
    feedBox.el,
    h("div", { class: "two" }, accessField, pagesField),
    syncField,
    msg,
    h("div", { class: "row" }, h("button", { class: "btn primary", type: "submit", text: tx("Add") })),
  );
  guardUnsaved(form);
  const dlg = modal(tx("Add knowledge"), form);
}

const SYNC_OPTIONS = [[0, tx("Only when I click Sync")], [6, tx("Every 6 hours")], [24, tx("Daily")], [168, tx("Weekly")]];
/** A feed's items show for 7 days after a read: the server wants it read again a day before (144 hours at most). */
const FEED_MAX_SYNC_HOURS = 144;
/** The choices of Keep in sync, the current one included; a feed is never read weekly. */
function syncOptions(current, feed) {
  const offered = feed ? SYNC_OPTIONS.filter(([v]) => v <= FEED_MAX_SYNC_HOURS) : SYNC_OPTIONS;
  const opts = offered.some(([v]) => v === (current ?? 0)) ? offered : [...offered, [current, plural(current, tx("Every hour"), tx("Every {0} hours", current))]];
  return opts.map(([v, t]) => h("option", { value: String(v), text: t }));
}
function syncSelect(current, feed = false) {
  const sel = h("select", { name: "syncIntervalHours" }, syncOptions(current, feed));
  sel.value = String(current ?? 0);
  return sel;
}

function sourceEdit(s) {
  const f = {
    name: h("input", { name: "name", value: s.name, required: true, maxlength: 200 }),
    description: descriptionInput(s.description),
    url: h("input", { name: "url", type: "url", maxlength: 2048, value: s.url ?? "" }),
    access: h("input", { name: "access", value: s.access.join(", ") }),
    maxPages: h("input", { name: "maxPages", type: "number", min: 1, max: 5000, step: 1, value: String(s.maxPages) }),
    sync: syncSelect(s.syncIntervalHours, s.type === "suggestions"),
  };
  const msg = h("div");
  const crawled = !isPushed(s);
  const apiBox = s.type === "api" ? apiSettings(s, () => f.url.value.trim()) : s.type === "suggestions" ? feedSettings(s, () => f.url.value.trim()) : null;
  apiBox?.show(true);
  const form = h(
    "form",
    {
      onsubmit: (e) =>
        busySubmit(e, async () => {
          msg.replaceChildren();
          try {
            const body = { name: f.name.value.trim(), description: f.description.value.trim() || null, access: csv(f.access.value) };
            if (crawled) Object.assign(body, { url: f.url.value.trim(), maxPages: Number(f.maxPages.value), syncIntervalHours: Number(f.sync.value) || null });
            if (apiBox) body[s.type === "suggestions" ? "feed" : "config"] = apiBox.value();
            await api("PATCH", `/sources/${s.id}`, body);
            dlg.close();
            route();
          } catch (err) {
            msg.replaceChildren(errorNotice(err, form));
          }
        }),
    },
    field(tx("Name"), f.name),
    // A feed's items are public suggestions: no description for search, no access tags.
    s.type === "suggestions" ? null : field(tx("Description"), f.description, DESCRIPTION_HINT()),
    crawled ? field(tx("URL"), f.url) : null,
    apiBox?.el,
    s.type === "suggestions" ? null : field(tx("Access tags"), f.access, tx("Changing tags applies to all stored documents immediately.")),
    crawled ? h("div", { class: "two" }, field(apiBox ? tx("Max items") : tx("Max pages"), f.maxPages), field(tx("Keep in sync"), f.sync)) : null,
    msg,
    h("div", { class: "row" }, h("button", { class: "btn primary", type: "submit", text: tx("Save") })),
  );
  guardUnsaved(form);
  const dlg = modal(tx("Edit {0}", s.name), form, apiBox ? { wide: true } : undefined);
}

const BODY_FORMATS = [["text", tx("Plain text")], ["markdown", tx("Markdown")], ["html", tx("HTML")]];
/** How a date with the year last (05/01/2026) is read. */
const DATE_ORDERS = [["dmy", tx("Day first (31/12/2026)")], ["mdy", tx("Month first (12/31/2026)")]];
const PAGINATION = [
  ["none", tx("None (one request)")],
  ["page", tx("Page number")],
  ["offset", tx("Offset")],
  ["cursor", tx("Cursor")],
  ["nextUrl", tx("Next page URL")],
];

/** Why reading an API failed, by the API's code (test preview; `seconds`: the test's time limit, when it ran out); null for an unknown code. */
function apiReadProblem(code, status, seconds) {
  switch (code) {
    case "http_error":
      if (status === 429 || status === 503) return tx("The API asked to wait (error {0}): try the test again later. A sync waits and tries again.", status);
      return status === 401 || status === 403
        ? tx("The API refused access (error {0}): check the headers with the API key or token.", status)
        : tx("The API answered with error {0}: check the address.", status ?? "?");
    case "not_json":
      return tx("The address did not return JSON: check that it is the API's address, not a web page.");
    case "unreachable":
      return tx("The API could not be reached: check the address.");
    case "timeout":
      return seconds ? tx("The API did not answer within {0} seconds, the longest a test waits. A sync waits longer.", seconds) : tx("The API did not answer in time.");
    case "blocked_address":
      return outboundProblem("blocked_address");
    case "items_not_found":
      return tx("No list was found at the items path: check it (leave it empty when the response is the list itself).");
    default:
      return null;
  }
}

/**
 * Settings of an API source: headers (write-only), where the items are, field mapping, body format,
 * templates and pagination, with a test that shows the first documents without saving.
 */
function apiSettings(s, currentUrl) {
  const c = s?.config ?? {};
  const fields = c.fields ?? {};
  const p = c.pagination ?? { type: "none" };
  const select = (options, value, name) => {
    const el = h("select", { name }, options.map(([v, t]) => h("option", { value: v, text: t })));
    el.value = value;
    return el;
  };
  const f = {
    headers: h("textarea", { name: "config.headers", class: "mono", rows: 2, value: "", placeholder: c.headerNames?.length ? tx("Configured: {0}. Leave empty to keep.", c.headerNames.join(", ")) : '{ "Authorization": "Bearer …" }' }),
    itemsPath: h("input", { name: "config.itemsPath", class: "mono", value: c.itemsPath ?? "", placeholder: tx("empty = the response is the list") }),
    title: h("input", { name: "config.fields.title", class: "mono", value: fields.title ?? "", placeholder: "title" }),
    body: h("input", { name: "config.fields.body", class: "mono", value: Array.isArray(fields.body) ? fields.body.join(", ") : (fields.body ?? ""), placeholder: "body, summary" }),
    id: h("input", { name: "config.fields.id", class: "mono", value: fields.id ?? "", placeholder: "id" }),
    url: h("input", { name: "config.fields.url", class: "mono", value: fields.url ?? "", placeholder: "link" }),
    published: h("input", { name: "config.fields.published", class: "mono", value: fields.published ?? "", placeholder: "date" }),
    modified: h("input", { name: "config.fields.modified", class: "mono", value: fields.modified ?? "", placeholder: "updated_at" }),
    bodyFormat: select(BODY_FORMATS, c.bodyFormat ?? "text", "config.bodyFormat"),
    dateOrder: select(DATE_ORDERS, c.dateOrder ?? "dmy", "config.dateOrder"),
    template: h("textarea", { name: "config.template", class: "mono", rows: 3, value: c.template ?? "", placeholder: "# {{title}}\n\n{{body}}" }),
    urlTemplate: h("input", { name: "config.urlTemplate", class: "mono", value: c.urlTemplate ?? "", placeholder: "https://example.com/news/{{id}}" }),
    pagination: select(PAGINATION, p.type, "config.pagination.type"),
    param: h("input", { name: "config.pagination.param", class: "mono", value: p.param ?? "" }),
    sizeParam: h("input", { name: "config.pagination.sizeParam", class: "mono", value: p.sizeParam ?? "", placeholder: "per_page" }),
    size: h("input", { name: "config.pagination.size", type: "number", min: 1, max: 1000, step: 1, value: p.size ?? "" }),
    cursorPath: h("input", { name: "config.pagination.cursorPath", class: "mono", value: p.cursorPath ?? "", placeholder: "meta.next_cursor" }),
    nextPath: h("input", { name: "config.pagination.nextPath", class: "mono", value: p.nextPath ?? "", placeholder: "links.next" }),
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
      dateOrder: f.dateOrder.value,
      ...opt("template", f.template),
      ...opt("urlTemplate", f.urlTemplate),
      pagination: {
        type: t,
        ...(["page", "offset", "cursor"].includes(t) ? { ...opt("param", f.param), ...opt("sizeParam", f.sizeParam), ...(f.size.value ? { size: Number(f.size.value) } : {}) } : {}),
        ...(t === "cursor" ? opt("cursorPath", f.cursorPath) : {}),
        ...(t === "nextUrl" ? opt("nextPath", f.nextPath) : {}),
      },
    };
    if (f.headers.value.trim()) config.headers = parseJson(f.headers.value, f.headers);
    return config;
  };

  const out = h("div", { "aria-live": "polite" });
  const testBtn = h("button", {
    class: "btn",
    type: "button",
    text: tx("Test"),
    onclick: (e) =>
      busy(e.currentTarget, async () => {
        out.replaceChildren(h("p", { class: "muted", text: tx("Reading the API…") }));
        try {
          const r = await api("POST", "/sources/test-api", { url: currentUrl(), config: value(), ...(s ? { sourceId: s.id } : {}) });
          out.replaceChildren(
            h("p", { class: "small", text: plural(r.itemCount, tx("{0} item in the first page. The first documents, as they will be stored:", r.itemCount), tx("{0} items in the first page. The first documents, as they will be stored:", r.itemCount)) }),
            ...(r.documents.length
              ? r.documents.map((d) =>
                  h(
                    "div",
                    { class: "card", style: "margin-top:8px", dir: "auto" },
                    h("strong", { text: d.title }),
                    h("div", { class: "small muted", text: [d.url, d.published && tx("published {0}", d.published), `id: ${d.externalId}`].filter(Boolean).join(" · ") }),
                    h("pre", { style: "white-space:pre-wrap;overflow-wrap:anywhere;max-height:220px;overflow:auto", text: d.content }),
                  ),
                )
              : [h("p", { class: "muted", text: tx("No item yields a document: check the title and content fields.") })]),
          );
        } catch (err) {
          // The API's own code when it gives one; servers before 1.0.42 only say "could not read the API: …".
          const d = err.details && !Array.isArray(err.details) ? err.details : {};
          const why = apiReadProblem(d.code ?? d.reason, d.status, d.seconds) ?? (/^could not read the API/.test(err.message ?? "") ? tx("The API could not be read.") : null);
          out.replaceChildren(why ? h("div", { class: "notice error", role: "alert" }, why, technicalDetails(err.message)) : errorNotice(err, el.closest("form") ?? undefined));
        }
      }),
  });

  const el = h(
    "fieldset",
    { class: "box" },
    h("legend", { text: tx("API settings") }),
    h("p", { class: "muted small", style: "margin:0", text: tx("Only GET requests are supported. Put the authentication (API key, bearer token) in the headers.") }),
    field(
      tx("Headers (JSON, stored encrypted)"),
      f.headers,
      c.headersUnreadable ? h("span", { class: "bad", text: tx("Headers not readable: enter them again.") }) : tx("For example an API key or bearer token. Never shown again after saving."),
    ),
    field(tx("Items path"), f.itemsPath, tx("Where the list is in the response, as a dotted path (e.g. data.items). Leave empty when the response is the list itself.")),
    h("div", { class: "two" }, field(tx("Title field (required)"), f.title), field(tx("Content fields (required)"), f.body, tx("One or more, comma-separated, joined in this order."))),
    h("div", { class: "two" }, field(tx("ID field (optional)"), f.id, tx("A stable key of each item. Without it, title and date identify the item.")), field(tx("URL field (optional)"), f.url)),
    h("div", { class: "two" }, field(tx("Publication date field (optional)"), f.published), field(tx("Last update field (optional)"), f.modified)),
    field(
      tx("Date order"),
      f.dateOrder,
      tx("How a date with the year last is read, e.g. 05/01/2026. ISO dates (2026-01-05) and Unix times are read either way. A date inside other text (Thu, 01/15/2026 - 11:40) is read when it is the only one there."),
    ),
    h("div", { class: "two" }, field(tx("Content format"), f.bodyFormat), field(tx("URL template (optional)"), f.urlTemplate, tx("For items without their own address, e.g. https://example.com/news/{{id}}."))),
    field(tx("Document template (optional)"), f.template, tx("The document text, with {{field}} placeholders (dotted paths allowed); {{field|url}} reads a field as a link, without HTML. Empty: the title, then the content fields.")),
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

/** Why an item of a feed is not used, by the API's code. */
const FEED_SKIPS = {
  no_text: tx("no text"),
  too_short: tx("shorter than 3 characters"),
  too_long: tx("longer than 120 characters"),
  personal_data: tx("looks like personal data"),
  duplicate: tx("listed already"),
};

/**
 * Settings of a feed of suggested questions: headers (write-only), where the items are, which fields hold the
 * text, language, rank, page and id, the language of items without one, the next page; with a test that shows
 * the first items by rank and why any would be skipped. Defaults read a content_feed feed.
 */
function feedSettings(s, currentUrl) {
  const c = s?.feed ?? {};
  const fields = c.fields ?? {};
  const next = c.pagination?.type === "nextUrl" ? (c.pagination.nextPath ?? "") : s ? "" : "next";
  const input = (name, value, placeholder) => h("input", { name, class: "mono", value: value ?? "", placeholder });
  const f = {
    headers: h("textarea", { name: "feed.headers", class: "mono", rows: 2, value: "", placeholder: c.headerNames?.length ? tx("Configured: {0}. Leave empty to keep.", c.headerNames.join(", ")) : '{ "X-Content-Feed-Key": "…" }' }),
    itemsPath: input("feed.itemsPath", c.itemsPath ?? "items", tx("empty = the response is the list")),
    text: input("feed.fields.text", fields.text ?? "title", "title"),
    language: input("feed.fields.language", fields.language ?? "lang", "lang"),
    rank: input("feed.fields.rank", fields.rank ?? "data.rank", "data.rank"),
    url: input("feed.fields.url", fields.url ?? "data.target.url", "data.target.url"),
    id: input("feed.fields.id", fields.id ?? "id", "id"),
    fallback: input("feed.language", c.language ?? "", ""),
    nextPath: input("feed.pagination.nextPath", next, "next"),
  };
  f.fallback.maxLength = 3;
  const value = () => {
    const feed = {
      itemsPath: f.itemsPath.value.trim(),
      fields: { text: f.text.value.trim(), language: f.language.value.trim(), rank: f.rank.value.trim(), url: f.url.value.trim(), id: f.id.value.trim() },
      ...(f.fallback.value.trim() ? { language: f.fallback.value.trim().toLowerCase() } : {}),
      pagination: f.nextPath.value.trim() ? { type: "nextUrl", nextPath: f.nextPath.value.trim() } : { type: "none" },
    };
    if (f.headers.value.trim()) feed.headers = parseJson(f.headers.value, f.headers);
    return feed;
  };
  const out = h("div", { "aria-live": "polite" });
  const testBtn = h("button", {
    class: "btn",
    type: "button",
    text: tx("Test"),
    onclick: (e) =>
      busy(e.currentTarget, async () => {
        out.replaceChildren(h("p", { class: "muted", text: tx("Reading the feed…") }));
        try {
          const r = await api("POST", "/sources/test-feed", { url: currentUrl(), feed: value(), ...(s ? { sourceId: s.id } : {}) });
          out.replaceChildren(
            h("p", { class: "small", text: plural(r.itemCount, tx("{0} item read. The first, by rank:", r.itemCount), tx("{0} items read. The first, by rank:", r.itemCount)) }),
            r.items.length
              ? h(
                  "table",
                  { class: "stacked" },
                  headRow(tx("Rank"), tx("Suggested question"), tx("Language"), ""),
                  h(
                    "tbody",
                    {},
                    r.items.map((i) =>
                      h(
                        "tr",
                        {},
                        h("td", { "data-label": tx("Rank"), text: String(i.rank) }),
                        h("td", { dir: "auto", "data-label": tx("Suggested question"), text: i.text || "—" }),
                        h("td", { "data-label": tx("Language"), text: i.language }),
                        h("td", {}, i.skipped ? h("span", { class: "badge warn", text: tx("Skipped: {0}", FEED_SKIPS[i.skipped] ?? i.skipped) }) : h("span", { class: "badge ok", text: tx("Used") })),
                      ),
                    ),
                  ),
                )
              : h("p", { class: "muted", text: tx("The feed has no items.") }),
          );
        } catch (err) {
          const d = err.details && !Array.isArray(err.details) ? err.details : {};
          const why = apiReadProblem(d.code ?? d.reason, d.status, d.seconds);
          out.replaceChildren(why ? h("div", { class: "notice error", role: "alert" }, why, technicalDetails(err.message)) : errorNotice(err, el.closest("form") ?? undefined));
        }
      }),
  });
  const el = h(
    "fieldset",
    { class: "box" },
    h("legend", { text: tx("Feed settings") }),
    h("p", { class: "muted small", style: "margin:0", text: tx("At most 100 items are read, by rank. An item shows only while the assistant's sources answer it. A feed that fails or answers an empty list keeps its last items for 7 days.") }),
    field(
      tx("Headers (JSON, stored encrypted)"),
      f.headers,
      c.headersUnreadable ? h("span", { class: "bad", text: tx("Headers not readable: enter them again.") }) : tx("For example an access key. Never shown again after saving."),
    ),
    h("div", { class: "two" }, field(tx("Items path"), f.itemsPath), field(tx("Text field"), f.text, tx("The phrase visitors see."))),
    h("div", { class: "two" }, field(tx("Language field"), f.language), field(tx("Language of items without one"), f.fallback, tx("Empty: the installation's language."))),
    h("div", { class: "two" }, field(tx("Rank field"), f.rank, tx("Lower first. Empty: the order of the list.")), field(tx("Page field (optional)"), f.url, tx("The page people chose for it."))),
    h("div", { class: "two" }, field(tx("ID field (optional)"), f.id), field(tx("Next page URL in the response"), f.nextPath, tx("Empty: one request."))),
    h("div", { class: "row" }, testBtn),
    out,
  );
  return {
    el,
    value,
    /** Shown (and its required field enforced) only for feeds. */
    show(on) {
      el.hidden = !on;
      f.text.required = on;
    },
  };
}

/** Why one uploaded file was not added, by the API's code (file_type, file_too_large…); null for an unknown code. */
function uploadProblem(r) {
  switch (r.code) {
    case "file_type":
      return tx("This kind of file is not accepted, or its content does not match its name.");
    case "file_empty":
      return tx("The file is empty.");
    case "file_unreadable":
      return tx("The file could not be read: it may be damaged or protected by a password, or have no text in it.");
    case "file_too_large":
      // The limits themselves (`pageLimits`) are in the server's words under Technical details.
      if (r.pageLimits) return tx("The file has too much content to read whole: split it into smaller files.");
      return r.limit ? tx("The file is too large (at most {0}).", fmtBytes(r.limit)) : tx("The file is too large.");
    default:
      return null;
  }
}

function uploadDialog(s) {
  const input = h("input", { type: "file", multiple: true, accept: ".pdf,.docx,.md,.markdown,.txt,.html,.htm,.csv,.json" });
  const out = h("div", { "aria-live": "polite" });
  const form = h(
    "form",
    {
      onsubmit: (e) =>
        busySubmit(e, async () => {
          if (!input.files.length) return;
          const fd = new FormData();
          for (const file of input.files) fd.append("file", file);
          out.replaceChildren(h("p", { class: "muted", text: plural(input.files.length, tx("Reading {0} file…", input.files.length), tx("Reading {0} files…", input.files.length)) }));
          try {
            const { results } = await api("POST", `/sources/${s.id}/files`, fd);
            out.replaceChildren(
              h(
                "table",
                { class: "stacked" },
                headRow(tx("File"), tx("Result"), tx("Title")),
                h(
                  "tbody",
                  {},
                  results.map((r) =>
                    h(
                      "tr",
                      {},
                      // A name breaks only where it does not fit, not to make room for the technical details.
                      h("td", { dir: "auto", "data-label": tx("File"), style: "overflow-wrap:break-word", text: r.name }),
                      h(
                        "td",
                        { "data-label": tx("Result") },
                        r.error
                          ? h("div", { class: "bad" }, uploadProblem(r) ?? tx("This file could not be added."), uploadProblem(r) && !r.pageLimits ? null : technicalDetails(r.error))
                          : h("span", { class: "badge ok", text: r.changed ? tx("saved") : tx("unchanged") }),
                      ),
                      h("td", { class: "small muted", dir: "auto", "data-label": r.title ? tx("Title") : "", text: r.title ?? "" }),
                    ),
                  ),
                ),
              ),
            );
          } catch (err) {
            out.replaceChildren(errorNotice(err));
          }
        }),
    },
    field(tx("Files"), input, tx("PDF, Word (.docx), Markdown, HTML, text, CSV or JSON, up to 20 MB each. A file with the same name replaces the earlier version. Scanned PDFs need OCR first.")),
    h("div", { class: "row" }, h("button", { class: "btn primary", type: "submit", text: tx("Upload") })),
    out,
  );
  const dlg = modal(tx("Upload to {0}", s.name), form, { wide: true });
  dlg.addEventListener("close", () => route());
}


/** Documents of a source, 500 at a time, with a filter by title. */
async function documentsDialog(s) {
  const PAGE = 500;
  const body = h("div", {}, h("p", { class: "muted", text: tx("Loading…") }));
  modal(tx("{0} · documents", s.name), body, { wide: true });
  let docs = [];
  // As listed on the page (it may be older than the documents); and whether the server has more.
  let total = s.documentCount ?? 0;
  let more = false;
  const filter = h("input", { type: "search", placeholder: tx("Filter by title"), "aria-label": tx("Filter by title"), style: "max-width:320px" });
  const filterRow = h("div", { class: "row", style: "margin-bottom:8px" }, filter);
  const count = h("p", { class: "small muted", "aria-live": "polite" });
  const rows = h("tbody");
  const table = h("table", {}, headRow(tx("Title"), tx("Passages"), tx("Updated"), canEdit() ? "" : []), rows);
  const empty = h("p", { class: "muted", text: tx("No documents.") });
  const moreBtn = h("button", { class: "btn", type: "button", text: tx("Show more") });
  const draw = () => {
    const q = filter.value.trim().toLowerCase();
    const shown = q ? docs.filter((d) => d.title.toLowerCase().includes(q)) : docs;
    rows.replaceChildren(...shown.map(docRow));
    count.textContent = more
      ? total > docs.length
        ? tx("Showing {0} of {1} documents; the filter looks only at the ones shown.", fmtNumber(docs.length), fmtNumber(total))
        : tx("Showing the first {0} documents; the filter looks only at the ones shown.", fmtNumber(docs.length))
      : q
        ? tx("{0} of {1} documents match.", fmtNumber(shown.length), fmtNumber(docs.length))
        : "";
    filterRow.hidden = table.hidden = !docs.length;
    empty.hidden = docs.length > 0;
    moreBtn.hidden = !more;
  };
  const docRow = (d) =>
    h(
      "tr",
      {},
      h("td", { dir: "auto" }, d.url ? h("a", { href: d.url, target: "_blank", rel: "noopener noreferrer", text: d.title }) : d.title),
      h("td", { text: fmtNumber(d.chunkCount) }),
      h("td", { class: "small", text: fmtDate(d.updatedAt) }),
      canEdit()
        ? h(
            "td",
            { class: "row" },
            h("button", {
              class: "btn danger",
              type: "button",
              text: tx("Delete"),
              onclick: safely(async () => {
                // An uploaded file is gone for good; a crawled page comes back at the next sync.
                const question = s.type === "manual"
                  ? tx("Delete \"{0}\"? The uploaded file cannot be recovered: to have it again, upload it again.", d.title)
                  : tx("Delete \"{0}\"? Answers stop using it. If it is still at its source, it may come back at a later sync.", d.title);
                if (!(await confirmAction(question, tx("Delete")))) return;
                await api("DELETE", `/sources/${s.id}/documents/${d.id}`);
                await load(true);
              }),
            }),
          )
        : null,
    );
  /** The first page again (reset) or the next one. */
  const load = async (reset) => {
    const page = await api("GET", `/sources/${s.id}/documents?limit=${PAGE}&offset=${reset ? 0 : docs.length}`);
    docs = reset ? page : [...docs, ...page];
    more = page.length === PAGE;
    total = more ? Math.max(total, docs.length) : docs.length;
    draw();
  };
  moreBtn.onclick = safely(() => load(false));
  filter.oninput = draw;

  const f = {
    title: h("input", { name: "title", required: true, maxlength: 200 }),
    url: h("input", { name: "url", type: "url", maxlength: 2048, placeholder: tx("optional") }),
    content: h("textarea", { name: "content", required: true, rows: 8, placeholder: tx("Markdown or plain text") }),
  };
  const msg = h("div");
  // Only manual sources accept pushed documents: crawled and API sources are kept in sync by the server.
  const pushForm =
    s.type !== "manual" || !canEdit()
      ? null
      : h(
          "form",
          {
            onsubmit: (e) =>
              busySubmit(e, async () => {
                msg.replaceChildren();
                try {
                  await api("PUT", `/sources/${s.id}/documents`, { title: f.title.value.trim(), url: f.url.value.trim() || null, content: f.content.value });
                  saved();
                  msg.replaceChildren(notice(tx("Saved.")));
                  await load(true);
                } catch (err) {
                  msg.replaceChildren(errorNotice(err, pushForm));
                }
              }),
          },
          h("div", { class: "two" }, field(tx("Title"), f.title), field(tx("URL"), f.url)),
          field(tx("Content"), f.content),
          msg,
          h("div", { class: "row" }, h("button", { class: "btn primary", type: "submit", text: tx("Save document") })),
        );
  const saved = pushForm ? guardUnsaved(pushForm) : () => {};
  try {
    await load(true);
  } catch (err) {
    body.replaceChildren(errorNotice(err));
    return;
  }
  body.replaceChildren(
    ...present(
      filterRow,
      count,
      table,
      empty,
      moreBtn,
      pushForm ? h("h2", { style: "margin-top:20px", text: tx("Add or replace a document") }) : null,
      pushForm,
    ),
  );
}
