// ------------------------------------------------------------------ inbox (live handoffs)
import { allowed } from "../lib/auth.js";
import { tx } from "../lib/i18n.js";
import { api, confirmAction, errorText, fmtDate, h, notice, present, showError } from "../lib/ui.js";
import { refreshLater, route } from "../lib/nav.js";
import { correctButton } from "./answers.js";
import { attachmentThumbs, runTraces, traceButton } from "./conversations.js";

const INBOX_TABS = [
  ["waiting", tx("Waiting")],
  ["active", tx("Active")],
  ["mine", tx("Mine")],
  ["resolved", tx("Resolved")],
];

export async function inbox(main) {
  const params = new URLSearchParams(location.hash.split("?")[1] ?? "");
  const tab = params.get("tab") ?? "waiting";
  const openId = params.get("c");
  const go = (t, c) => (location.hash = `#/inbox?tab=${t}${c ? `&c=${encodeURIComponent(c)}` : ""}`);
  const query = tab === "mine" ? "handoff=active&assignee=me" : `handoff=${tab}`;
  const page = await api("GET", `/conversations?limit=100&${query}`);
  const canReply = allowed("conversations:reply");

  const list = h(
    "div",
    { class: "inbox-list" },
    page.items.length
      ? page.items.map((c) =>
          h(
            "button",
            { class: `inbox-item${c.id === openId ? " current" : ""}`, onclick: () => go(tab, c.id) },
            h("strong", { text: c.title || tx("(untitled)") }),
            h("span", { class: "small muted", text: c.handoffReason || c.subjectId.slice(0, 40) }),
            h("span", { class: "small muted" }, c.mode === "human" ? h("span", { class: "badge ok", text: c.assignee?.name ?? tx("person") }) : null, ` ${fmtDate(c.updatedAt)}`),
          ),
        )
      : h("p", { class: "muted small", style: "padding:8px", text: tab === "waiting" ? tx("Nobody is waiting. Handoffs appear here as soon as a visitor asks for a person.") : tx("Nothing here.") }),
  );
  const pane = h("div", { class: "inbox-pane card" });
  main.append(
    h("div", { class: "row", style: "margin-bottom:12px" }, INBOX_TABS.map(([t, label]) => h("button", { class: `btn${t === tab ? " primary" : ""}`, text: label, onclick: () => go(t) }))),
    h("div", { class: "inbox" }, h("div", { class: "card", style: "padding:6px" }, list), pane),
  );

  if (!openId) pane.append(h("p", { class: "muted", text: tx("Choose a conversation.") }));
  else {
    const conv = await api("GET", `/conversations/${encodeURIComponent(openId)}`);
    // After taking over or handing back, follow the conversation to the tab it now belongs to.
    await conversationPane(pane, openId, conv, canReply, (next) => go(next ?? tab, openId));
  }

  // Refresh the queue while the page is open.
  const tick = () => {
    if (!location.hash.startsWith("#/inbox")) return;
    // Don't re-render under someone typing a reply.
    if (pane.contains(document.activeElement) && document.activeElement.value) refreshLater(tick, 8000);
    else route();
  };
  refreshLater(tick, 8000);
}

async function conversationPane(pane, id, conv, canReply, refresh) {
  const thread = h("div", { class: "inbox-thread" });
  const header = h("div", { class: "top", style: "margin-bottom:8px" });
  const state = conv;
  let lastCount = -1;
  const draw = async () => {
    const msgs = await api("GET", `/conversations/${id}/messages?limit=200`);
    if (msgs.items.length === lastCount) return;
    lastCount = msgs.items.length;
    const traces = await runTraces(id);
    thread.replaceChildren(
      ...msgs.items.map((m, i) =>
        h(
          "div",
          { class: `bubble ${m.role === "user" ? "visitor" : m.author ? "person" : "ai"}` },
          h("div", { class: "who" }, m.role === "user" ? tx("Visitor") : m.author ? m.author.name : tx("Assistant"), traceButton(traces.get(m.id)), correctButton(msgs.items, i, state?.assistantId)),
          h("div", { class: "body", text: m.content }),
          attachmentThumbs(id, m),
          h("div", { class: "small muted", text: fmtDate(m.createdAt) }),
        ),
      ),
    );
    thread.scrollTop = thread.scrollHeight;
  };
  const act = async (fn, nextTab) => {
    try {
      await fn();
      refresh(nextTab);
      route();
    } catch (err) {
      showError(errorText(err));
    }
  };
  const human = state?.mode === "human";
  header.append(...present(
    h("div", {}, h("h2", { style: "margin:0", text: state?.title || tx("Conversation") }), h("div", { class: "small muted", text: state ? `${state.subjectId}${state.handoffReason ? ` · ${state.handoffReason}` : ""}` : "" })),
    canReply
      ? h(
          "div",
          { class: "row" },
          human ? null : h("button", { class: "btn primary", text: tx("Take over"), onclick: () => act(() => api("POST", `/conversations/${id}/assign`, {}), "active") }),
          human ? h("button", { class: "btn", text: tx("Hand back to assistant"), onclick: () => act(() => api("POST", `/conversations/${id}/release`, { resolve: false }), "waiting") }) : null,
          state?.handoffResolvedAt && !human ? null : h("button", { class: "btn", text: tx("Resolve"), onclick: () => act(() => api("POST", `/conversations/${id}/release`, { resolve: true }), "resolved") }),
        )
      : null,
  ));
  const input = h("textarea", { placeholder: human ? tx("Reply to the visitor…") : tx("Replying takes the conversation over from the assistant…"), rows: 3, "aria-label": tx("Reply") });
  const draftNote = h("div", { class: "small muted", "aria-live": "polite" });
  // Bumped on every edit and send, so a draft that arrives after the person changed the reply is dropped.
  let revision = 0;
  input.addEventListener("input", () => revision++);
  // The AI writes a reply into the box; the person reads, edits and sends it. Nothing is sent here.
  const draftButton = h("button", {
    class: "btn",
    type: "button",
    text: tx("Draft with AI"),
    onclick: async () => {
      if (input.value.trim() && !(await confirmAction(tx("Replace what you have written with a draft?"), tx("Replace"), { danger: false }))) return;
      draftButton.disabled = true;
      draftNote.replaceChildren(tx("Writing a draft from the conversation and your knowledge…"));
      const at = revision;
      try {
        const r = await api("POST", `/conversations/${id}/draft`);
        if (!input.isConnected) return;
        if (revision !== at) return draftNote.replaceChildren(tx("The draft was not used: the reply changed while it was being written."));
        input.value = r.draft;
        input.rows = Math.min(14, Math.max(3, r.draft.split("\n").length + 1));
        input.focus();
        draftNote.replaceChildren(
          tx("Draft: check it and fill in the parts in square brackets, such as [check: …], before sending."),
          ...(r.sources.length
            ? [" ", tx("From:"), " ", ...r.sources.flatMap((x, i) => [i ? ", " : "", x.url ? h("a", { href: x.url, target: "_blank", rel: "noopener", text: x.title }) : x.title])]
            : [" ", tx("No matching knowledge was found.")]),
        );
      } catch (err) {
        draftNote.replaceChildren(notice(errorText(err), true));
      } finally {
        draftButton.disabled = false;
      }
    },
  });
  const form = canReply
    ? h(
        "form",
        {
          onsubmit: async (e) => {
            e.preventDefault();
            const content = input.value.trim();
            if (!content) return;
            // Emptied while sending, so a refresh meanwhile cannot carry the sent text into a new composer.
            input.value = "";
            revision++;
            draftNote.replaceChildren();
            const routeAtSend = pane.closest(".page")?.dataset.route;
            try {
              await api("POST", `/conversations/${id}/reply`, { content });
              if (!human) {
                refresh("active");
                return route();
              }
              await draw();
            } catch (err) {
              // Give the text back to this conversation's composer, or the one that replaced it during a
              // refresh of the same route; if that conversation is no longer open, show it in the message.
              const composer = input.isConnected
                ? input
                : routeAtSend && document.querySelector(`main > .page[data-route="${CSS.escape(routeAtSend)}"] .inbox-pane textarea`);
              if (composer) {
                composer.value = composer.value ? `${content}\n${composer.value}` : content;
                // Counts as an edit, so a draft still being written does not replace the restored text.
                composer.dispatchEvent(new Event("input"));
              }
              showError(composer ? errorText(err) : `${errorText(err)}\n\n${tx("Not sent:")}\n${content}`);
            }
          },
        },
        input,
        draftNote,
        h("div", { class: "row" }, h("button", { class: "btn primary", type: "submit", text: tx("Send") }), draftButton, h("span", { class: "small muted", text: tx("Ctrl+Enter to send. The visitor sees your reply instantly.") })),
      )
    : null;
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) form?.requestSubmit();
  });
  pane.append(...present(header, thread, form));
  await draw();
  // Live updates of the open conversation.
  const timer = setInterval(() => (pane.isConnected ? draw().catch(() => {}) : clearInterval(timer)), 2500);
}

