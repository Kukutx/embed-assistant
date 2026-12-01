// ------------------------------------------------------------------ insights
import { allowed } from "../lib/auth.js";
import { tx } from "../lib/i18n.js";
import { api, fmtDate, h, hashParam, present } from "../lib/ui.js";
import { verifyAnswerDialog, withoutCitations } from "./answers.js";
import { addToSuite } from "./evals.js";
import { topicsCard } from "./knowledge.js";

export async function insights(main) {
  const days = Number(hashParam("days") ?? 30);
  const ins = await api("GET", `/insights?days=${days}`);
  const stat = (k, v) => h("div", { class: "card stat" }, h("div", { class: "v", text: String(v) }), h("div", { class: "k", text: k }));
  const pct = (n, d) => (d ? `${Math.round((100 * n) / d)}%` : "—");
  const list = (title, hint, rows, empty) =>
    h(
      "div",
      { class: "card" },
      h("h2", { text: title }),
      hint ? h("p", { class: "muted small", text: hint }) : null,
      rows.length ? h("table", {}, h("tbody", {}, rows)) : h("p", { class: "muted", text: empty }),
    );
  main.append(...present(
    h("div", { class: "row", style: "margin-bottom:12px" }, ...[7, 30, 90].map((d) => h("button", { class: `btn${d === days ? " primary" : ""}`, text: tx("{0} days", d), onclick: () => (location.hash = `#/insights?days=${d}`) }))),
    h(
      "div",
      { class: "grid", style: "margin-bottom:16px" },
      stat(tx("Conversations"), ins.conversations),
      ins.resolution ? stat(tx("Resolved by the assistant"), ins.resolution.rate === null ? "—" : `${Math.round(ins.resolution.rate * 100)}%`) : null,
      stat(tx("Questions"), ins.questions),
      stat(tx("Answered from knowledge"), pct(ins.questions - ins.unanswered, ins.questions)),
      stat(tx("Handoffs to people"), `${ins.handoffs} (${pct(ins.handoffs, ins.conversations)})`),
      stat(tx("Satisfaction"), ins.satisfaction === null ? "—" : `${Math.round(ins.satisfaction * 100)}%`),
      stat(tx("Ratings"), `${ins.feedbackUp} 👍 · ${ins.feedbackDown} 👎`),
    ),
    await topicsCard(days),
    ins.resolution?.engaged
      ? h(
          "p",
          { class: "muted small", style: "margin:-8px 0 16px" },
          tx("Resolved: {0} of {1} conversations with an answer. Not resolved: ", ins.resolution.resolved, ins.resolution.engaged) +
            tx("{0} handed to a person, {1} with an answer rated not helpful, ", ins.resolution.handedOff, ins.resolution.downvoted) +
            tx("{0} whose last question found no knowledge (a conversation can count in several).", ins.resolution.noKnowledge),
        )
      : null,
    list(
      tx("Knowledge gaps"),
      tx("Questions for which no relevant knowledge was found. Writing or fixing these docs improves answers the most."),
      ins.knowledgeGaps.map((q) =>
        h(
          "tr",
          {},
          h("td", { text: q.question }),
          h("td", { class: "small muted", text: `${q.count}×` }),
          h("td", { class: "small muted", text: fmtDate(q.lastAskedAt) }),
          h(
            "td",
            { class: "row" },
            allowed("knowledge:write") ? h("button", { class: "btn", text: tx("Write the answer"), onclick: () => verifyAnswerDialog({ question: q.question }) }) : null,
            allowed("config:write") ? h("button", { class: "btn", text: tx("Add to evals"), onclick: () => addToSuite(q.question) }) : null,
          ),
        ),
      ),
      tx("No gaps in this period."),
    ),
    ins.searches?.count
      ? list(
          tx("Searches without results ({0} of {1} searches)", ins.searches.withoutResults, ins.searches.count),
          tx("Queries typed in a search box using the search API that matched no knowledge."),
          ins.searches.gaps.map((q) => h("tr", {}, h("td", { text: q.question }), h("td", { class: "small muted", text: `${q.count}×` }), h("td", { class: "small muted", text: fmtDate(q.lastAskedAt) }))),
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
          h("td", {}, h("strong", { text: d.question || tx("(question not found)") }), h("div", { class: "small muted clamp", text: d.answer }), d.comment ? h("div", { class: "small", text: `“${d.comment}”` }) : null),
          h("td", { class: "small muted", text: fmtDate(d.createdAt) }),
          d.question && allowed("knowledge:write")
            ? h("td", {}, h("button", { class: "btn", text: tx("Correct this answer"), onclick: () => verifyAnswerDialog({ question: d.question, answer: withoutCitations(d.answer ?? ""), assistantId: d.assistantId ?? null }) }))
            : null,
        ),
      ),
      tx("No negative ratings in this period."),
    ),
    list(
      tx("Top questions"),
      null,
      ins.topQuestions.map((q) => h("tr", {}, h("td", { text: q.question }), h("td", { class: "small muted", text: `${q.count}×` }))),
      tx("No questions yet."),
    ),
    list(
      tx("Tools"),
      null,
      ins.tools.map((t) => h("tr", {}, h("td", {}, h("code", { text: t.name })), h("td", { class: "small", text: tx("{0} calls", t.calls) }), h("td", { class: `small${t.errors ? " bad" : " muted"}`, text: tx("{0} errors", t.errors) }))),
      tx("No tool calls in this period."),
    ),
    list(
      tx("Guardrails"),
      tx("Questions refused and answers replaced by the assistants' guardrails."),
      ins.guardrails.map((g) => h("tr", {}, h("td", { text: GUARDRAIL_LABELS[g.kind] ?? g.kind }), h("td", { class: "small", text: `${g.count}×` }))),
      tx("Nothing was blocked in this period."),
    ),
  ));
}

export const GUARDRAIL_LABELS = {
  term: tx("Blocked term in the question"),
  topic: tx("Blocked topic"),
  harmful: tx("Harmful request (moderation)"),
  injection: tx("Prompt injection attempt"),
  answer_term: tx("Answer contained a blocked term (replaced)"),
};

