// ------------------------------------------------------------------ verified answers
import { allowed } from "../lib/auth.js";
import { tx } from "../lib/i18n.js";
import { api, confirmAction, errorText, field, fmtDate, h, modal, notice, showError } from "../lib/ui.js";
import { route } from "../lib/nav.js";
import { saveFile } from "./evals.js";

const firstLine = (text) => text.split("\n")[0].trim();
/** One question line as the server stores it (a leading "#" would make it a heading), and the key two wordings match on. */
const questionText = (line) => line.trim().replace(/^#+\s*/, "");
const questionKey = (line) => questionText(line).toLowerCase().replace(/\s+/g, " ");
/** An assistant reply as a starting point for a verified answer: without its [n] citation marks. */
export const withoutCitations = (text) => text.replace(/ ?\[\d{1,2}\]/g, "").trim();

/** The verified answers of one source: filter, add, edit, delete, import and export as CSV. */
export async function answersDialog(s) {
  const body = h("div", {}, h("p", { class: "muted", text: tx("Loading…") }));
  const dlg = modal(tx("{0} · verified answers", s.name), body, { wide: true });
  dlg.addEventListener("close", () => route());
  let items = [];
  let editing = null;
  // Counts the drafts opened in the editor, so a save that ends late only touches the draft it saved.
  let session = 0;
  const f = {
    question: h("textarea", { required: true, rows: 2, maxlength: 2000, placeholder: tx("How do I reset my password?") }),
    answer: h("textarea", { required: true, rows: 6, maxlength: 20000, placeholder: tx("The answer, as the assistant should give it. Markdown is fine.") }),
  };
  const msg = h("div");
  const save = h("button", { class: "btn primary", type: "submit", text: tx("Save answer") });
  const cancel = h("button", { class: "btn", type: "button", hidden: true, text: tx("Cancel"), onclick: () => edit(null) });
  const formTitle = h("h2", { style: "margin-top:20px", text: tx("Add an answer") });
  const edit = (a) => {
    editing = a;
    session += 1;
    f.question.value = a?.question ?? "";
    f.answer.value = a?.answer ?? "";
    formTitle.textContent = a ? tx("Edit answer") : tx("Add an answer");
    cancel.hidden = !a;
    msg.replaceChildren();
    if (a) f.question.focus();
  };
  const filter = h("input", { type: "search", placeholder: tx("Filter"), "aria-label": tx("Filter"), oninput: () => draw() });
  const tbody = h("tbody");
  const count = h("span", { class: "small muted" });
  const draw = () => {
    const q = filter.value.trim().toLowerCase();
    const shown = items.filter((a) => !q || `${a.question}\n${a.answer}`.toLowerCase().includes(q));
    count.textContent = tx("{0} answers", items.length);
    tbody.replaceChildren(
      ...shown.map((a) => {
        const [main, ...more] = a.question.split("\n");
        return h(
          "tr",
          {},
          h(
            "td",
            {},
            h("strong", { text: main }),
            more.length ? h("div", { class: "small muted", text: tx("Also asked as: {0}", more.join(" · ")) }) : null,
            h("div", { class: "small clamp", text: a.answer }),
          ),
          h("td", { class: "small muted", text: `${fmtDate(a.updatedAt)}${a.updatedBy ? ` · ${a.updatedBy}` : ""}` }),
          h(
            "td",
            { class: "row" },
            h("button", { class: "btn", type: "button", text: tx("Edit"), onclick: () => edit(a) }),
            h("button", {
              class: "btn danger",
              type: "button",
              text: tx("Delete"),
              onclick: async () => {
                if (!(await confirmAction(tx("Delete the answer to \"{0}\"?", main), tx("Delete")))) return;
                try {
                  await api("DELETE", `/sources/${s.id}/answers/${a.id}`);
                  if (editing?.id === a.id) edit(null);
                  await load();
                } catch (err) {
                  showError(errorText(err));
                }
              },
            }),
          ),
        );
      }),
    );
    if (!shown.length) tbody.append(h("tr", {}, h("td", { colspan: 3, class: "muted", text: items.length ? tx("No answer matches.") : tx("No verified answers yet.") })));
  };
  const load = async () => {
    items = await api("GET", `/sources/${s.id}/answers`);
    draw();
  };
  const fileInput = h("input", { type: "file", accept: ".csv,.tsv,.txt,text/csv", hidden: true });
  const csvHint = h("p", { id: `csv-hint-${s.id}`, class: "muted small", style: "margin:0 0 8px", text: tx("Two columns: question and answer. More ways to ask a question go on extra lines of its cell. A row with a question that already exists replaces its answer.") });
  const importOut = h("div");
  fileInput.addEventListener("change", async () => {
    const file = fileInput.files[0];
    fileInput.value = "";
    if (!file) return;
    let saved = 0;
    try {
      const pairs = answerRows(parseDelimited(await file.text()));
      if (!pairs.length) throw new Error(tx("No rows with a question and an answer were found."));
      importOut.replaceChildren(notice(tx("Importing {0} answers…", pairs.length)));
      const total = { created: 0, updated: 0, unchanged: 0 };
      for (let i = 0; i < pairs.length; i += 1000) {
        const r = await api("POST", `/sources/${s.id}/answers/import`, { items: pairs.slice(i, i + 1000) });
        for (const k of Object.keys(total)) total[k] += r[k];
        saved = i + 1000;
      }
      importOut.replaceChildren(notice(tx("Imported: {0} new, {1} updated, {2} unchanged.", total.created, total.updated, total.unchanged)));
      await load();
    } catch (err) {
      // Batches before the failed one are saved: say so, and show them.
      importOut.replaceChildren(notice(saved ? `${errorText(err)} ${tx("The first {0} rows were saved before the error.", saved)}` : errorText(err), true));
      await load().catch(() => {});
    }
  });
  const exportCsv = () =>
    saveFile(
      `${s.name.replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "") || "answers"}.csv`,
      // The byte order mark makes spreadsheet apps read the file as UTF-8.
      `\uFEFF${toCsv([["question", "answer"], ...items.map((a) => [a.question, a.answer])])}`,
      "text/csv",
    );
  body.replaceChildren(
    h("p", { class: "muted small", text: tx("Questions with the answer your team checked. When a visitor's question matches one of them, assistants that read this source answer from it and follow it over other sources. Add other ways people ask as extra lines of the question; with an embedding model, differently worded questions match too.") }),
    h(
      "div",
      { class: "row", style: "margin-bottom:8px" },
      filter,
      count,
      h("span", { style: "flex:1" }),
      fileInput,
      h("button", { class: "btn", type: "button", text: tx("Import CSV"), "aria-describedby": csvHint.id, onclick: () => fileInput.click() }),
      h("button", { class: "btn", type: "button", text: tx("Export CSV"), onclick: exportCsv }),
    ),
    csvHint,
    importOut,
    h("table", {}, h("thead", {}, h("tr", {}, [tx("Question and answer"), tx("Updated"), ""].map((t) => h("th", { text: t })))), tbody),
    formTitle,
    h(
      "form",
      {
        onsubmit: async (e) => {
          e.preventDefault();
          save.disabled = true;
          const target = editing;
          const opened = session;
          const sent = { question: f.question.value, answer: f.answer.value };
          try {
            const saved = await api("PUT", `/sources/${s.id}/answers`, { ...(target ? { id: target.id } : {}), ...sent });
            // Clear the editor only if it still holds what was saved: another answer may be open now, or this one edited further.
            if (session === opened && f.question.value === sent.question && f.answer.value === sent.answer) edit(null);
            else if (!target && session === opened) {
              // A new answer's draft changed during the save: keep the text, and save further changes to that answer.
              editing = saved;
              formTitle.textContent = tx("Edit answer");
              cancel.hidden = false;
            }
            await load();
            msg.replaceChildren(notice(tx("Saved.")));
          } catch (err) {
            msg.replaceChildren(notice(errorText(err), true));
          } finally {
            save.disabled = false;
          }
        },
      },
      field(tx("Question"), f.question, tx("One question per line: the first is shown, the others are more ways visitors ask it.")),
      field(tx("Answer"), f.answer),
      msg,
      h("div", { class: "row" }, save, cancel),
    ),
  );
  await load().catch((err) => body.replaceChildren(notice(errorText(err), true)));
}

/**
 * Save a question and its answer as a verified answer: from an assistant reply ("Correct this
 * answer"), a question the knowledge did not cover, or one rated not helpful.
 */
export async function verifyAnswerDialog({ question, answer = "", assistantId = null }) {
  const [sources, assistantsList, suites] = await Promise.all([
    api("GET", "/sources"),
    allowed("config:write") ? api("GET", "/assistants") : [],
    allowed("config:write") ? api("GET", "/evals").then((r) => r.items).catch(() => []) : [],
  ]);
  const answerSources = sources.filter((s) => s.type === "answers");
  const pick = h(
    "select",
    {},
    answerSources.map((s) => h("option", { value: s.id, text: s.name })),
    h("option", { value: "", text: tx("New: {0}", tx("Verified answers")) }),
  );
  const f = {
    question: h("textarea", { value: question, rows: 2, required: true, maxlength: 2000 }),
    answer: h("textarea", { value: answer, rows: 8, required: true, maxlength: 20000, placeholder: tx("The answer, as the assistant should give it. Markdown is fine.") }),
  };
  // Assistants that should use the answer: the ones already reading the source, plus this
  // conversation's assistant (or every assistant, for a new source with no conversation behind it).
  const useIn = assistantsList.map((a) => ({ a, box: h("input", { type: "checkbox", value: a.id }) }));
  /** The answer saved by an earlier try of this dialog, so trying again after a later step failed updates it. */
  let savedAnswer = null;
  const syncUse = () => {
    for (const { a, box } of useIn) {
      const reads = pick.value && a.sourceIds.includes(pick.value);
      box.disabled = !!reads;
      box.checked = reads || (assistantId ? a.id === assistantId : !pick.value);
    }
  };
  pick.addEventListener("change", syncUse);
  syncUse();
  const evalPick = suites.length
    ? h("select", {}, h("option", { value: "", text: tx("No") }), suites.map((x) => h("option", { value: x.id, text: x.name })))
    : null;
  const msg = h("div");
  const dlg = modal(
    tx("Save as verified answer"),
    h(
      "form",
      {
        onsubmit: async (e) => {
          e.preventDefault();
          // What was submitted, even if the fields change while the requests below run.
          const question = f.question.value;
          const answer = f.answer.value;
          try {
            if (!pick.value) {
              // Selected at once, so trying again after a later step failed reuses it.
              const created = await api("POST", "/sources", { name: tx("Verified answers"), type: "answers", url: null, access: ["public"], maxPages: 1 });
              pick.prepend(h("option", { value: created.id, text: created.name }));
              pick.value = created.id;
            }
            const sourceId = pick.value;
            // A question the source already answers (in any of its wordings) gets its answer replaced, not a second one;
            // after a failed later step, trying again updates the answer saved the first time.
            const asked = questionKey(firstLine(question));
            const existing =
              savedAnswer?.sourceId === sourceId
                ? savedAnswer
                : (await api("GET", `/sources/${sourceId}/answers`)).find((x) => x.question.split("\n").some((l) => questionKey(l) === asked));
            const merged = existing ? mergeLines(existing.question, question) : question;
            if (merged.length > 2000) throw new Error(tx("The question lines are too long together ({0} of 2000 characters): remove some.", merged.length));
            const saved = await api("PUT", `/sources/${sourceId}/answers`, { ...(existing ? { id: existing.id } : {}), question: merged, answer });
            savedAnswer = saved;
            for (const { a, box } of useIn) {
              if (box.checked && !a.sourceIds.includes(sourceId)) {
                // Added on the server, so changes others made to the assistant meanwhile stay.
                a.sourceIds = (await api("POST", `/assistants/${a.id}/sources`, { sourceId, changeNote: tx("Added verified answers") })).sourceIds;
              }
            }
            if (evalPick?.value) {
              // The visitor's wording as the question; the saved answer's document as the source to cite.
              await api("POST", `/evals/${evalPick.value}/cases`, { cases: [{ question: firstLine(question), expectedAnswer: answer.trim(), expectedSources: [saved.documentId] }] });
            }
            dlg.close();
          } catch (err) {
            msg.replaceChildren(notice(errorText(err), true));
          }
        },
      },
      field(tx("Save in"), pick),
      field(tx("Question"), f.question, tx("One question per line: the first is shown, the others are more ways visitors ask it.")),
      field(tx("Answer"), f.answer),
      useIn.length
        ? h("fieldset", { class: "box" }, h("legend", { text: tx("Used by") }), useIn.map(({ a, box }) => h("label", { class: "check" }, box, a.name)))
        : null,
      evalPick ? field(tx("Also add to evaluation suite"), evalPick, tx("Checks on every run that the assistant still gives this answer.")) : null,
      msg,
      h("div", { class: "row" }, h("button", { class: "btn primary", type: "submit", text: tx("Save") })),
    ),
    { wide: true },
  );
}

/** Question lines of both texts, each once (ignoring case), in order. */
function mergeLines(a, b) {
  const seen = new Set();
  return `${a}\n${b}`
    .split("\n")
    .map(questionText)
    .filter((l) => l && !seen.has(questionKey(l)) && seen.add(questionKey(l)))
    .join("\n");
}

/** "Correct this answer" for an assistant reply, with the visitor question before it. */
export function correctButton(msgs, i, assistantId) {
  const m = msgs[i];
  if (m.role !== "assistant" || m.author || m.status !== "complete" || !allowed("knowledge:write")) return null;
  const question = msgs.slice(0, i).reverse().find((x) => x.role === "user")?.content ?? "";
  return h("button", {
    class: "btn small",
    type: "button",
    text: tx("Correct this answer"),
    title: tx("Save the right answer as a verified answer: assistants will follow it next time."),
    // A reply that found no knowledge is no starting point for the right answer.
    onclick: () => verifyAnswerDialog({ question, answer: m.citations.length ? withoutCitations(m.content) : "", assistantId }),
  });
}

/** Rows of a CSV or TSV file; quoted cells may hold separators, quotes and line breaks. The separator is guessed from the first line. */
function parseDelimited(text) {
  text = text.replace(/^\uFEFF/, "");
  // Count candidate separators in the first record, outside quoted cells (which may hold any of them).
  const counts = { "\t": 0, ";": 0, ",": 0 };
  for (let i = 0, quoted = false; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') quoted = !quoted;
    else if (!quoted && (ch === "\n" || ch === "\r")) break;
    else if (!quoted && ch in counts) counts[ch]++;
  }
  const [sep, most] = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
  return parseRows(text, most ? sep : ",");
}

function parseRows(text, sep) {
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch !== '"') cell += ch;
      else if (text[i + 1] === '"') {
        cell += '"';
        i++;
      } else quoted = false;
    } else if (ch === '"' && cell === "") quoted = true;
    else if (ch === sep) {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += ch;
  }
  if (cell || row.length) rows.push([...row, cell]);
  return rows.filter((r) => r.some((c) => c.trim()));
}

/** Question and answer pairs from spreadsheet rows; a first row naming the columns is skipped. */
function answerRows(rows) {
  const header = /^(questions?|domand[ae]|preguntas?|fragen?|perguntas?|问题|問題)$/i;
  return rows
    .filter((r, i) => !(i === 0 && header.test((r[0] ?? "").trim())))
    .map((r) => ({ question: (r[0] ?? "").trim(), answer: (r[1] ?? "").trim() }))
    .filter((p) => p.question && p.answer);
}

function toCsv(rows) {
  return rows.map((r) => r.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(",")).join("\r\n") + "\r\n";
}

