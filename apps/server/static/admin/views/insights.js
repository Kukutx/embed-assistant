// ------------------------------------------------------------------ insights
import { allowed } from "../lib/auth.js";
import { LANG, plural, tx } from "../lib/i18n.js";
import { languageName } from "../lib/languages.js";
import { api, busySubmit, errorNotice, field, fmtDate, fmtNumber, guardUnsaved, h, hashParam, maskedText, modal, present, safely } from "../lib/ui.js";
import { verifyAnswerDialog, withoutCitations } from "./answers.js";
import { addToSuite } from "./evals.js";
import { topicsCard } from "./knowledge.js";

export async function insights(main) {
  const days = Number(hashParam("days") ?? 30);
  const ins = await api("GET", `/insights?days=${days}`);
  const stat = (k, v) => h("div", { class: "card stat" }, h("div", { class: "v", text: String(v) }), h("div", { class: "k", text: k }));
  const percent = new Intl.NumberFormat(LANG, { style: "percent", maximumFractionDigits: 0 });
  const rate = (r) => (r === null || r === undefined ? "—" : percent.format(r));
  const pct = (n, d) => (d ? percent.format(n / d) : "—");
  /** A visitor's question in a table: up to three lines, all of it on hover and for screen readers. */
  const question = (text) => h("td", {}, h("div", { class: "clamp", dir: "auto", title: text.slice(0, 1000), text }));
  /** A button that opens a dialog after loading: pressed once, failures shown. */
  const act = (label, open) => h("button", { class: "btn", type: "button", text: label, onclick: safely(open) });
  const list = (title, hint, rows, empty) =>
    h(
      "div",
      { class: "card" },
      h("h2", { text: title }),
      hint ? h("p", { class: "muted small", text: hint }) : null,
      rows.length ? h("table", { class: "stacked" }, h("tbody", {}, rows)) : h("p", { class: "muted", text: empty }),
    );
  main.append(...present(
    h("div", { class: "row", style: "margin-bottom:12px" }, ...[7, 30, 90].map((d) => h("button", { class: `btn${d === days ? " primary" : ""}`, text: tx("{0} days", d), onclick: () => (location.hash = `#/insights?days=${d}`) }))),
    h(
      "div",
      { class: "grid", style: "margin-bottom:16px" },
      stat(tx("Conversations"), fmtNumber(ins.conversations)),
      ins.resolution ? stat(tx("Resolved by the assistant"), rate(ins.resolution.rate)) : null,
      stat(tx("Questions"), fmtNumber(ins.questions)),
      stat(tx("Answered from knowledge"), pct(ins.questions - ins.unanswered, ins.questions)),
      stat(tx("Handoffs to people"), `${fmtNumber(ins.handoffs)} (${pct(ins.handoffs, ins.conversations)})`),
      stat(tx("Satisfaction"), rate(ins.satisfaction)),
      stat(tx("Ratings"), `${fmtNumber(ins.feedbackUp)} 👍 · ${fmtNumber(ins.feedbackDown)} 👎`),
    ),
    await topicsCard(days),
    ins.resolution?.engaged
      ? h("p", {
          class: "muted small",
          style: "margin:-8px 0 16px",
          // One sentence, so each language can order the counts its own way.
          text: tx("Resolved: {0} of {1} conversations with an answer. Not resolved: {2} handed to a person, {3} with an answer rated not helpful, {4} whose last question went without an answer (a conversation can count in several).", ...["resolved", "engaged", "handedOff", "downvoted", "noKnowledge"].map((k) => fmtNumber(ins.resolution[k]))),
        })
      : null,
    // Roles that cannot read conversations get the figures, not what visitors wrote.
    ins.quotesWithheld ? withheldCard(ins) : quoteLists(ins, { list, question, act }),
    list(
      tx("Tools"),
      null,
      ins.tools.map((t) => h("tr", {}, h("td", {}, h("code", { text: t.name })), h("td", { class: "small", text: plural(t.calls, tx("{0} call", fmtNumber(t.calls)), tx("{0} calls", fmtNumber(t.calls))) }), h("td", { class: `small${t.errors ? " bad" : " muted"}`, text: plural(t.errors, tx("{0} error", fmtNumber(t.errors)), tx("{0} errors", fmtNumber(t.errors))) }))),
      tx("No tool calls in this period."),
    ),
    list(
      tx("Guardrails"),
      tx("Questions refused and answers replaced by the assistants' guardrails."),
      ins.guardrails.map((g) => h("tr", {}, h("td", { text: GUARDRAIL_LABELS[g.kind] ?? g.kind }), h("td", { class: "small", text: `${fmtNumber(g.count)}×` }))),
      tx("Nothing was blocked in this period."),
    ),
  ));
}

/** In place of the lists that quote visitors: why they are not shown, and the figures that stay. */
function withheldCard(ins) {
  return h(
    "div",
    { class: "card" },
    h("h2", { text: tx("What visitors wrote") }),
    h("p", { class: "muted", text: tx("Knowledge gaps, top questions and rated answers quote what visitors wrote, so they are shown only to roles that can read conversations. The figures on this page include them.") }),
    ins.searches?.count ? h("p", { class: "small", style: "margin-bottom:0", text: tx("Searches without results: {0} of {1}.", fmtNumber(ins.searches.withoutResults), fmtNumber(ins.searches.count)) }) : null,
  );
}

/** Knowledge gaps, searches without results, answers rated not helpful and top questions, as visitors wrote them. */
function quoteLists(ins, { list, question, act }) {
  return [
    list(
      tx("Knowledge gaps"),
      tx("Questions without an answer: nothing relevant was found, or the assistant searched again and could cite nothing. Writing or fixing these docs improves answers the most."),
      ins.knowledgeGaps.map((q) =>
        h(
          "tr",
          {},
          question(maskedText(q.question)),
          h("td", { class: "small muted", text: `${fmtNumber(q.count)}×` }),
          h("td", { class: "small muted", text: fmtDate(q.lastAskedAt) }),
          h(
            "td",
            { class: "row" },
            // Copies of a visitor's words: shown masked as on screen, and masked again by the server when saved.
            allowed("knowledge:write") ? act(tx("Write the answer"), () => verifyAnswerDialog({ question: maskedText(q.question), fromVisitor: true })) : null,
            allowed("config:write") ? act(tx("Add to a test set"), () => addToSuite(maskedText(q.question), { fromVisitor: true })) : null,
          ),
        ),
      ),
      tx("No gaps in this period."),
    ),
    ins.searches?.count
      ? list(
          tx("Searches without results ({0} of {1} searches)", fmtNumber(ins.searches.withoutResults), fmtNumber(ins.searches.count)),
          tx("Queries typed in a search box using the search API that matched no knowledge."),
          ins.searches.gaps.map((q) => h("tr", {}, question(maskedText(q.question)), h("td", { class: "small muted", text: `${fmtNumber(q.count)}×` }), h("td", { class: "small muted", text: fmtDate(q.lastAskedAt) }))),
          tx("Every search found something."),
        )
      : null,
    list(
      tx("Answers rated not helpful"),
      null,
      ins.downvoted.map((d) =>
        h(
          "tr",
          {},
          h(
            "td",
            {},
            h("strong", { class: "clamp", dir: "auto", title: d.question ? maskedText(d.question).slice(0, 1000) : undefined, text: d.question ? maskedText(d.question) : tx("(question not found)") }),
            h("div", { class: "small muted clamp", dir: "auto", text: maskedText(d.answer) }),
            d.comment ? h("div", { class: "small clamp", dir: "auto", title: d.comment.slice(0, 1000), text: `“${d.comment}”` }) : null,
          ),
          h("td", { class: "small muted", text: fmtDate(d.createdAt) }),
          d.question && allowed("knowledge:write")
            ? h("td", { class: "row" }, act(tx("Correct this answer"), () => verifyAnswerDialog({ question: maskedText(d.question), answer: withoutCitations(d.answer ?? ""), assistantId: d.assistantId ?? null, fromVisitor: true })))
            : null,
        ),
      ),
      tx("No negative ratings in this period."),
    ),
    list(
      tx("Top questions"),
      null,
      ins.topQuestions.map((q) =>
        h(
          "tr",
          {},
          question(maskedText(q.question)),
          h("td", { class: "small muted", text: `${fmtNumber(q.count)}×` }),
          // Shown to visitors only once a person adds it, masked, and rewrites it if needed.
          allowed("config:write") ? h("td", { class: "row" }, act(tx("Add to suggested questions"), () => addSuggestionDialog(maskedText(q.question)))) : null,
        ),
      ),
      tx("No questions yet."),
    ),
  ];
}

/**
 * Adds a visitor's question to an assistant's suggested questions, in the list of a language. The server masks
 * personal data; while the text stays as the visitor wrote it, the console shows where it came from.
 */
async function addSuggestionDialog(question) {
  const list = await api("GET", "/assistants");
  if (!list.length) {
    location.hash = "#/assistants";
    return;
  }
  const asked = question.trim();
  const pick = h("select", { name: "assistant" }, list.map((a) => h("option", { value: a.id, text: a.name })));
  const lang = h("select", { name: "language" });
  const text = h("textarea", { name: "text", value: asked, rows: 2, maxlength: 120, required: true, dir: "auto" });
  const mark = h("span", { class: "visitor-words", role: "status" });
  const current = h("p", { class: "small muted", dir: "auto" });
  const langField = field(tx("Language"), lang);
  const chosen = () => list.find((a) => a.id === pick.value);
  const showList = () => {
    const a = chosen();
    const items = (lang.value ? a.texts?.[lang.value]?.suggestions : a.suggestions) ?? [];
    current.textContent = items.length ? tx("Already suggested: {0}", items.join(" · ")) : tx("No suggested questions in this language yet.");
  };
  const fill = () => {
    const a = chosen();
    const versions = Object.keys(a.texts ?? {}).filter((code) => code !== a.mainLanguage);
    lang.replaceChildren(h("option", { value: "", text: a.mainLanguage ? languageName(a.mainLanguage) : tx("Main texts") }), ...versions.map((code) => h("option", { value: code, text: languageName(code) })));
    langField.hidden = !versions.length;
    showList();
  };
  const showMark = () => {
    mark.textContent = text.value.trim() === asked ? tx("A visitor's words: rewrite them as the team would ask.") : "";
  };
  pick.addEventListener("change", fill);
  lang.addEventListener("change", showList);
  text.addEventListener("input", showMark);
  fill();
  showMark();
  const msg = h("div");
  const form = h(
    "form",
    {
      onsubmit: (e) =>
        busySubmit(e, async () => {
          const sent = text.value.trim();
          try {
            await api("POST", `/assistants/${pick.value}/suggestions`, { text: sent, ...(lang.value ? { language: lang.value } : {}), fromVisitor: sent === asked });
            saved?.();
            dlg.close();
          } catch (err) {
            msg.replaceChildren(errorNotice(err, form));
          }
        }),
    },
    field(tx("Assistant"), pick),
    langField,
    field(tx("Suggested question"), text, mark),
    current,
    h("p", { class: "muted small", text: tx("Personal data such as e-mail addresses and phone numbers is masked when saved. Visitors see it on the chat's start screen, in this language.") }),
    msg,
    h("div", { class: "row" }, h("button", { class: "btn primary", type: "submit", text: tx("Add") })),
  );
  const saved = guardUnsaved(form);
  const dlg = modal(tx("Add to suggested questions"), form);
}

export const GUARDRAIL_LABELS = {
  term: tx("Blocked term in the question"),
  topic: tx("Blocked topic"),
  harmful: tx("Harmful request (moderation)"),
  injection: tx("Prompt injection attempt"),
  answer_term: tx("Answer contained a blocked term (replaced)"),
};

