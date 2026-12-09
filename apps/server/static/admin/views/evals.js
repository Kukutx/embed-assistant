// ------------------------------------------------------------------ evaluations
import { allowed } from "../lib/auth.js";
import { plural, tx } from "../lib/i18n.js";
import { api, busy, busySubmit, confirmAction, csv, errorNotice, field, fmtDate, fmtDuration, fmtNumber, guardUnsaved, h, headRow, lines, modal, parseJson, safely, technicalDetails } from "../lib/ui.js";
import { refreshLater, route } from "../lib/nav.js";
import { GUARDRAIL_LABELS } from "./insights.js";

const pctOf = (x) => (x === null || x === undefined ? "—" : `${Math.round(x * 100)}%`);
const RUN_STATUS = { queued: tx("queued"), failed: tx("failed"), cancelled: tx("cancelled") };
const runBadge = (r) =>
  r.status === "completed"
    ? h("span", { class: `badge ${r.passed === r.total ? "ok" : "warn"}`, text: tx("{0}/{1} passed", r.passed, r.total) })
    : h("span", { class: `badge${r.status === "failed" ? " bad" : ""}`, text: r.status === "running" ? tx("running {0}/{1}", r.completed, r.total) : (RUN_STATUS[r.status] ?? r.status) });
/** Expected behavior of a case, as the API names it. */
const OUTCOMES = { answer: tx("Answer"), refuse: tx("Refuse"), handoff: tx("Hand off") };
/** Checks of a result, named like the expectations of a case. */
const CHECKS = { must_include: tx("Must include"), must_not_include: tx("Must not include"), sources: tx("Must cite"), outcome: tx("Expected behavior"), judge: tx("Reference answer") };

export async function evals(main) {
  const id = location.hash.split(/[/?]/)[2];
  if (id) return evalSuite(main, id);
  const [suites, assistantsList] = await Promise.all([api("GET", "/evals"), api("GET", "/assistants")]);
  const names = new Map(assistantsList.map((a) => [a.id, a.name]));
  const canWrite = allowed("config:write");
  main.append(
    h("p", { class: "muted", text: tx("Test sets of real questions with what a good answer must contain. Run them after changing instructions, models, knowledge or guardrails to measure quality and see what got worse before visitors do.") }),
    canWrite ? h("div", { class: "row", style: "margin-bottom:12px" }, h("button", { class: "btn primary", type: "button", text: tx("New test set"), onclick: () => suiteForm(null, assistantsList) })) : "",
    h(
      "div",
      { class: "card" },
      suites.items.length
        ? h(
            "table",
            {},
            headRow(tx("Test set"), tx("Assistant"), tx("Questions"), tx("Last run"), tx("Score"), ""),
            h(
              "tbody",
              {},
              suites.items.map((x) =>
                h(
                  "tr",
                  {},
                  h("td", {}, h("strong", { dir: "auto", text: x.name }), x.description ? h("div", { class: "small muted", dir: "auto", text: x.description }) : null),
                  h("td", { class: "small", dir: "auto", text: names.get(x.assistantId) ?? x.assistantId }),
                  h("td", { text: fmtNumber(x.caseCount) }),
                  h("td", {}, x.lastRun ? runBadge(x.lastRun) : h("span", { class: "muted small", text: tx("never") }), x.lastRun ? h("div", { class: "small muted", text: fmtDate(x.lastRun.createdAt) }) : null),
                  h("td", { text: pctOf(x.lastRun?.score) }),
                  h("td", { class: "row" }, h("button", { class: "btn", type: "button", text: tx("Open"), onclick: () => (location.hash = `#/evals/${x.id}`) })),
                ),
              ),
            ),
          )
        : h("p", { class: "muted", text: tx("No test sets yet. Start with 10-20 questions visitors really ask (Insights lists them), each with a phrase the answer must contain.") }),
    ),
  );
}

function suiteForm(suite, assistantsList, done = () => route()) {
  const f = {
    name: h("input", { name: "name", value: suite?.name ?? "", required: true, maxlength: 100 }),
    description: h("input", { name: "description", value: suite?.description ?? "", maxlength: 1000 }),
    assistantId: h("select", { name: "assistantId" }, assistantsList.map((a) => h("option", { value: a.id, text: a.name }))),
  };
  if (suite) f.assistantId.value = suite.assistantId;
  const msg = h("div");
  const form = h(
    "form",
    {
      onsubmit: (e) =>
        busySubmit(e, async () => {
          try {
            const body = { name: f.name.value.trim(), description: f.description.value.trim(), assistantId: f.assistantId.value };
            const out = await api(suite ? "PATCH" : "POST", suite ? `/evals/${suite.id}` : "/evals", body);
            dlg.close();
            if (suite) done();
            else location.hash = `#/evals/${out.id}`;
          } catch (err) {
            msg.replaceChildren(errorNotice(err, form));
          }
        }),
    },
    field(tx("Name"), f.name),
    field(tx("Description"), f.description),
    field(tx("Assistant"), f.assistantId),
    msg,
    h("div", { class: "row" }, h("button", { class: "btn primary", type: "submit", text: suite ? tx("Save") : tx("Create") })),
  );
  guardUnsaved(form);
  const dlg = modal(suite ? tx("Edit test set") : tx("New test set"), form);
}

function caseForm(suiteId, c, done) {
  const f = {
    question: h("textarea", { name: "question", value: c?.question ?? "", rows: 2, required: true, maxlength: 4000 }),
    expectedAnswer: h("textarea", { name: "expectedAnswer", value: c?.expectedAnswer ?? "", rows: 3, maxlength: 8000, placeholder: tx("Optional. An AI model compares the answer with it and gives a score from 1 to 5.") }),
    mustInclude: h("textarea", { name: "mustInclude", value: (c?.mustInclude ?? []).join("\n"), rows: 2, placeholder: tx("One phrase per line") }),
    mustNotInclude: h("textarea", { name: "mustNotInclude", value: (c?.mustNotInclude ?? []).join("\n"), rows: 2, placeholder: tx("One phrase per line") }),
    expectedSources: h("textarea", { name: "expectedSources", value: (c?.expectedSources ?? []).join("\n"), rows: 2, placeholder: tx("URL, document id or part of a title, one per line") }),
    expectedOutcome: h("select", { name: "expectedOutcome" }, h("option", { value: "", text: tx("Not checked") }), Object.entries(OUTCOMES).map(([v, t]) => h("option", { value: v, text: t }))),
    access: h("input", { name: "access", value: (c?.access ?? []).join(", "), placeholder: tx("e.g. customers, staff") }),
    tags: h("input", { name: "tags", value: (c?.tags ?? []).join(", ") }),
    history: h("textarea", {
      name: "history",
      value: (c?.history ?? []).map((t) => `${t.role === "user" ? tx("User") : tx("Assistant")}: ${t.content}`).join("\n"),
      rows: 3,
      placeholder: tx("Optional, for follow-up questions:\nUser: Do you ship to Canada?\nAssistant: Yes, in 5-7 days."),
    }),
  };
  f.expectedOutcome.value = c?.expectedOutcome ?? "";
  const msg = h("div");
  const form = h(
    "form",
    {
      onsubmit: (e) =>
        busySubmit(e, async () => {
          const body = {
            question: f.question.value.trim(),
            expectedAnswer: f.expectedAnswer.value.trim() || null,
            mustInclude: lines(f.mustInclude.value),
            mustNotInclude: lines(f.mustNotInclude.value),
            expectedSources: lines(f.expectedSources.value),
            expectedOutcome: f.expectedOutcome.value || null,
            access: csv(f.access.value),
            tags: csv(f.tags.value),
            history: parseHistory(f.history.value),
          };
          try {
            if (c) await api("PATCH", `/evals/${suiteId}/cases/${c.id}`, body);
            else await api("POST", `/evals/${suiteId}/cases`, { cases: [body] });
            dlg.close();
            done();
          } catch (err) {
            // A new question is sent as cases.0.…: its fields have the same names.
            if (Array.isArray(err.details)) for (const d of err.details) d.path = String(d.path ?? "").replace(/^cases\.0\./, "");
            msg.replaceChildren(errorNotice(err, form));
          }
        }),
    },
    field(tx("Question"), f.question),
    field(tx("Reference answer"), f.expectedAnswer),
    h("div", { class: "two" }, field(tx("Must include"), f.mustInclude), field(tx("Must not include"), f.mustNotInclude)),
    h("div", { class: "two" }, field(tx("Must cite"), f.expectedSources), field(tx("Expected behavior"), f.expectedOutcome, tx("Refuse: blocked by a guardrail or refused by the model (a polite “I can only help with…” counts as an answer). Hand off: passed to a person."))),
    field(tx("Earlier conversation"), f.history, tx("Lines starting with User: or Assistant: (a line without one continues the turn above).")),
    h("div", { class: "two" }, field(tx("Visitor access groups"), f.access, tx("Besides public; for restricted knowledge.")), field(tx("Tags"), f.tags)),
    msg,
    h("div", { class: "row" }, h("button", { class: "btn primary", type: "submit", text: c ? tx("Save") : tx("Add") })),
  );
  guardUnsaved(form);
  const dlg = modal(c ? tx("Edit question") : tx("Add question"), form, { wide: true });
}

/** Words that start a turn: the English ones and the console language's own (Utente:, 用户:…). */
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const USER_WORDS = () => ["user", "visitor", tx("User"), tx("Visitor")];
const TURN = () => new RegExp(`^\\s*(${[...USER_WORDS(), "assistant", "ai", tx("Assistant")].map(escape).join("|")})\\s*[:：]\\s*(.*)$`, "iu");

/** "User: …" / "Assistant: …" lines into turns; other lines continue the previous turn. */
function parseHistory(text) {
  const turns = [];
  const turn = TURN();
  const user = new Set(USER_WORDS().map((w) => w.toLowerCase()));
  for (const line of text.split("\n")) {
    const m = turn.exec(line);
    if (m) turns.push({ role: user.has(m[1].toLowerCase()) ? "user" : "assistant", content: m[2] });
    else if (turns.length && line.trim()) turns[turns.length - 1].content += `\n${line}`;
  }
  return turns.map((t) => ({ ...t, content: t.content.trim() })).filter((t) => t.content);
}

/** A question object as the import takes it. */
const isCase = (o) => !!o && typeof o === "object" && !Array.isArray(o) && typeof o.question === "string";
/** Text meant as JSON questions (it names the question field), not a question that starts with [ or {. */
const meantAsJson = (s) => /"question"\s*:/.test(s);

/**
 * Paste JSON (an array), JSON Lines, or plain questions one per line. A line that starts with [ or {
 * is JSON only when it is valid JSON of questions; JSON with a mistake in it is reported with its place.
 */
function parseCases(text, input) {
  const t = text.trim();
  if (!t) return [];
  if (t.startsWith("[")) {
    let all = null;
    try {
      all = JSON.parse(t);
    } catch {
      if (meantAsJson(t)) parseJson(t, input);
    }
    if (Array.isArray(all) && all.length && all.every(isCase)) return all;
    // A JSON list without the question field in each item is a mistake, not one long question.
    if (Array.isArray(all)) throw new Error(tx("Each item needs a \"question\" field (see the fields listed above)."));
  }
  return t
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l, i) => {
      if (!l.startsWith("{")) return { question: l };
      let one;
      try {
        one = JSON.parse(l);
      } catch {
        one = undefined;
        if (meantAsJson(l)) {
          try {
            parseJson(l);
          } catch (e) {
            throw new Error(tx("Line {0}: {1}", i + 1, e.message), { cause: e });
          }
        }
      }
      if (isCase(one)) return one;
      if (one && typeof one === "object" && !Array.isArray(one)) throw new Error(tx("Line {0}: {1}", i + 1, tx("Each item needs a \"question\" field (see the fields listed above).")));
      return { question: l };
    });
}

function importCases(suiteId, done, existing = []) {
  const area = h("textarea", { name: "cases", rows: 12, class: "mono", placeholder: 'How do I reset my password?\n{"question": "Do you ship to Canada?", "mustInclude": ["Canada"], "expectedOutcome": "answer"}' });
  const msg = h("div");
  const form = h(
    "form",
    {
      onsubmit: (e) =>
        busySubmit(e, async () => {
          msg.replaceChildren();
          let cases = [];
          try {
            cases = parseCases(area.value, area);
            if (!cases.length) throw new Error(tx("Nothing to import."));
            // The same question twice (here, or already in the test set): ask before adding it again.
            const key = (q) => q.trim().toLowerCase().replace(/\s+/g, " ");
            const seen = new Set(existing.map(key));
            const repeated = cases.filter((c) => {
              const k = key(c.question);
              if (seen.has(k)) return true;
              seen.add(k);
              return false;
            });
            if (repeated.length) {
              const list = repeated.slice(0, 5).map((c) => `“${c.question.slice(0, 80)}”`).join(", ") + (repeated.length > 5 ? " …" : "");
              const message = plural(repeated.length, tx("{0} question is already in this test set or listed twice: {1}. Import the others only?", repeated.length, list), tx("{0} questions are already in this test set or listed twice: {1}. Import the others only?", repeated.length, list));
              if (!(await confirmAction(message, tx("Import the others"), { danger: false }))) return;
              cases = cases.filter((c) => !repeated.includes(c));
              if (!cases.length) throw new Error(tx("Nothing to import."));
            }
            await api("POST", `/evals/${suiteId}/cases`, { cases });
            dlg.close();
            done();
          } catch (err) {
            // A refused value is named by its question (cases.2.expectedOutcome → Question “…” (expectedOutcome)).
            for (const x of Array.isArray(err.details) ? err.details : []) {
              const m = /^cases\.(\d+)(?:\.(.+))?$/.exec(x.path ?? "");
              const c = m && cases[Number(m[1])];
              if (c) x.label = `${tx("Question “{0}”", c.question.length > 60 ? `${c.question.slice(0, 60)}…` : c.question)}${m[2] ? ` (${m[2]})` : ""}`;
            }
            msg.replaceChildren(errorNotice(err));
          }
        }),
    },
    h("p", { class: "muted small", text: tx("One question per line, JSON Lines, or a JSON array of questions (fields: question, expectedAnswer, mustInclude, mustNotInclude, expectedSources, expectedOutcome, access, tags). Up to 500 per test set.") }),
    area,
    msg,
    h("div", { class: "row" }, h("button", { class: "btn primary", type: "submit", text: tx("Import") })),
  );
  guardUnsaved(form);
  const dlg = modal(tx("Import questions"), form, { wide: true });
}

/** Ask which suite to add a question to (from Insights). */
/** A question as a test case; `fromVisitor`: copied from what a visitor wrote, masked by the server. */
export async function addToSuite(question, { fromVisitor = false } = {}) {
  const suites = (await api("GET", "/evals")).items;
  if (!suites.length) {
    location.hash = "#/evals";
    return;
  }
  const select = h("select", { name: "suite" }, suites.map((x) => h("option", { value: x.id, text: x.name })));
  const q = h("textarea", { name: "question", value: question, rows: 2, maxlength: 4000 });
  const must = h("textarea", { name: "mustInclude", rows: 2, placeholder: tx("One phrase per line (optional)") });
  const msg = h("div");
  const form = h(
    "form",
    {
      onsubmit: (e) =>
        busySubmit(e, async () => {
          try {
            await api("POST", `/evals/${select.value}/cases`, { cases: [{ question: q.value.trim(), mustInclude: lines(must.value), ...(fromVisitor ? { fromVisitor } : {}) }] });
            dlg.close();
          } catch (err) {
            if (Array.isArray(err.details)) for (const d of err.details) d.path = String(d.path ?? "").replace(/^cases\.0\./, "");
            msg.replaceChildren(errorNotice(err, form));
          }
        }),
    },
    field(tx("Test set"), select),
    field(tx("Question"), q),
    field(tx("Must include"), must),
    msg,
    h("div", { class: "row" }, h("button", { class: "btn primary", type: "submit", text: tx("Add") })),
  );
  guardUnsaved(form);
  const dlg = modal(tx("Add to a test set"), form);
}

async function evalSuite(main, id) {
  const [suite, cases, runs, assistantsList] = await Promise.all([
    api("GET", `/evals/${id}`),
    api("GET", `/evals/${id}/cases`),
    api("GET", `/evals/${id}/runs`),
    api("GET", "/assistants"),
  ]);
  const names = new Map(assistantsList.map((a) => [a.id, a.name]));
  const canWrite = allowed("config:write");
  const reload = () => route();
  const active = runs.items.find((r) => r.status === "queued" || r.status === "running");
  if (active) refreshLater(reload, 2000);
  const heading = main.closest(".page")?.querySelector(".page-head h1");
  if (heading) heading.textContent = suite.name;

  const judge = h("input", { type: "checkbox", checked: true });
  const target = h("select", {}, assistantsList.map((a) => h("option", { value: a.id, text: a.id === suite.assistantId ? tx("{0} (default of the test set)", a.name) : a.name })));
  target.value = suite.assistantId;
  const version = h("select", {}, h("option", { value: "", text: tx("Live") }));
  const loadVersions = async () => {
    version.replaceChildren(h("option", { value: "", text: tx("Live") }));
    const v = await api("GET", `/assistants/${target.value}/versions`).catch(() => ({ items: [] }));
    version.append(...v.items.slice(1).map((x) => h("option", { value: String(x.version), text: `v${x.version}${x.note ? ` · ${x.note.slice(0, 40)}` : ""}` })));
  };
  target.addEventListener("change", loadVersions);
  if (canWrite) loadVersions();
  const runMsg = h("div");
  const start = async () => {
    runMsg.replaceChildren();
    try {
      await api("POST", `/evals/${id}/runs`, {
        judge: judge.checked,
        ...(target.value !== suite.assistantId ? { assistantId: target.value } : {}),
        ...(version.value ? { version: Number(version.value) } : {}),
      });
      reload();
    } catch (err) {
      runMsg.replaceChildren(errorNotice(err));
    }
  };
  const expectations = (c) => [
    c.expectedAnswer ? h("span", { class: "badge", text: tx("reference answer") }) : null,
    ...c.mustInclude.map((p) => h("span", { class: "badge ok", text: `+ ${p}` })),
    ...c.mustNotInclude.map((p) => h("span", { class: "badge bad", text: `− ${p}` })),
    ...c.expectedSources.map((p) => h("span", { class: "badge", text: tx("cites {0}", p) })),
    c.expectedOutcome ? h("span", { class: "badge warn", text: OUTCOMES[c.expectedOutcome] ?? c.expectedOutcome }) : null,
    ...c.tags.map((t) => h("span", { class: "badge", text: `#${t}` })),
    c.history?.length ? h("span", { class: "badge", text: tx("follow-up ({0} earlier turns)", c.history.length) }) : null,
  ];
  main.append(
    suite.description ? h("p", { class: "muted", dir: "auto", text: suite.description }) : "",
    canWrite
      ? h(
          "div",
          { class: "card" },
          h("h2", { text: tx("Run") }),
          h(
            "div",
            { class: "row" },
            h("label", { class: "check" }, tx("Assistant"), target),
            h("label", { class: "check" }, tx("Version"), version),
            h("label", { class: "check" }, judge, tx("Let an AI model compare answers with the reference answers")),
            h("button", { class: "btn primary", type: "button", text: active ? tx("Running…") : tx("Run test set"), disabled: !!active || !cases.items.length, onclick: (e) => busy(e.currentTarget, start) }),
            active
              ? h("button", {
                  class: "btn danger",
                  type: "button",
                  text: tx("Cancel"),
                  onclick: safely(async () => {
                    await api("POST", `/eval-runs/${active.id}/cancel`);
                    reload();
                  }),
                })
              : null,
          ),
          h("p", { class: "muted small", text: tx("Runs answer every question like a visitor would (no conversations are stored; actions, MCP and page tools never run) and use model tokens. Pick an earlier version to check whether a change helped, or another assistant to compare a changed copy on the same questions.") }),
          runMsg,
        )
      : "",
    h(
      "div",
      { class: "card" },
      h("h2", { text: tx("Runs") }),
      runs.items.length
        ? h(
            "table",
            {},
            headRow(tx("When"), tx("Assistant"), tx("Result"), tx("Score"), tx("Tokens"), ""),
            h(
              "tbody",
              {},
              runs.items.map((r) =>
                h(
                  "tr",
                  {},
                  h("td", { class: "small", text: fmtDate(r.createdAt) }, h("div", { class: "muted", text: r.createdBy ?? "" })),
                  h("td", { class: "small", dir: "auto", text: `${names.get(r.assistantId) ?? r.assistantId} v${r.assistantVersion}${r.pinnedVersion ? tx(" (saved version)") : ""}` }),
                  h("td", {}, runBadge(r), r.error ? h("div", { class: "small bad" }, tx("The run stopped with an error."), technicalDetails(r.error)) : null),
                  h("td", { text: pctOf(r.score) }),
                  h("td", { class: "small muted", text: fmtNumber(r.inputTokens + r.outputTokens) }),
                  h("td", { class: "row" }, h("button", { class: "btn", type: "button", text: tx("Results"), onclick: safely(() => evalRunDialog(r.id)) })),
                ),
              ),
            ),
          )
        : h("p", { class: "muted", text: tx("No runs yet.") }),
    ),
    h(
      "div",
      { class: "card" },
      h(
        "div",
        { class: "row", style: "justify-content:space-between;margin-bottom:8px" },
        h("h2", { text: tx("Test questions ({0})", fmtNumber(cases.items.length)), style: "margin:0" }),
        canWrite
          ? h(
              "div",
              { class: "row" },
              h("button", { class: "btn primary", type: "button", text: tx("Add question"), onclick: () => caseForm(id, null, reload) }),
              h("button", { class: "btn", type: "button", text: tx("Import"), onclick: () => importCases(id, reload, cases.items.map((c) => c.question)) }),
              h("button", { class: "btn", type: "button", text: tx("Export"), onclick: () => saveJson(`${suite.name}.json`, cases.items.map(({ id: _i, createdAt: _c, updatedAt: _u, ...rest }) => rest)) }),
              h("button", { class: "btn", type: "button", text: tx("Edit test set"), onclick: () => suiteForm(suite, assistantsList, reload) }),
              h("button", {
                class: "btn danger",
                type: "button",
                text: tx("Delete test set"),
                onclick: safely(async () => {
                  if (!(await confirmAction(tx("Delete \"{0}\" with its questions and runs?", suite.name), tx("Delete")))) return;
                  await api("DELETE", `/evals/${id}`);
                  location.hash = "#/evals";
                }),
              }),
            )
          : null,
      ),
      cases.items.length
        ? h(
            "table",
            {},
            h(
              "tbody",
              {},
              cases.items.map((c) =>
                h(
                  "tr",
                  {},
                  h("td", {}, h("div", { dir: "auto", text: c.question }), h("div", { class: "row", style: "margin-top:4px" }, expectations(c))),
                  canWrite
                    ? h(
                        "td",
                        { class: "row" },
                        h("button", { class: "btn", type: "button", text: tx("Edit"), onclick: () => caseForm(id, c, reload) }),
                        h("button", {
                          class: "btn danger",
                          type: "button",
                          text: tx("Delete"),
                          onclick: safely(async () => {
                            const question = c.question.length > 80 ? `${c.question.slice(0, 80)}…` : c.question;
                            if (!(await confirmAction(tx("Delete the question \"{0}\" from this test set?", question), tx("Delete")))) return;
                            await api("DELETE", `/evals/${id}/cases/${c.id}`);
                            reload();
                          }),
                        }),
                      )
                    : null,
                ),
              ),
            ),
          )
        : h("p", { class: "muted", text: tx("No questions yet.") }),
    ),
  );
}

function saveJson(filename, data) {
  saveFile(filename, JSON.stringify(data, null, 2), "application/json");
}

export function saveFile(filename, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = h("a", { href: url, download: filename });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

/** Items of a check's detail line ("missing: a, b"), for servers that send only the text. */
const listAfter = (detail, prefix) => (detail?.startsWith(prefix) ? detail.slice(prefix.length).split(", ").filter(Boolean) : null);

/**
 * What a failed check found, in words: from its code and params (`params.terms`…) when the server
 * gives them, else from its detail line. null when there is nothing to add to the check's name.
 */
function checkProblem(c) {
  const p = c.params ?? {};
  const d = c.detail ?? "";
  switch (c.check ?? c.name) {
    case "must_include": {
      const terms = p.terms ?? listAfter(d, "missing: ");
      return terms ? tx("Missing: {0}", terms.join(", ")) : null;
    }
    case "must_not_include": {
      const terms = p.terms ?? listAfter(d, "found: ");
      return terms ? tx("Contains: {0}", terms.join(", ")) : null;
    }
    case "sources": {
      const items = p.sources ?? p.terms ?? listAfter(d, "not cited: ");
      return items ? tx("Not cited: {0}", items.join(", ")) : null;
    }
    case "outcome": {
      const m = /^expected (\w+), got (\w+)$/.exec(d);
      const expected = p.expected ?? m?.[1];
      const got = p.actual ?? p.got ?? m?.[2];
      return expected && got ? tx("Expected: {0}. It did: {1}.", OUTCOMES[expected] ?? expected, OUTCOMES[got] ?? got) : null;
    }
    case "judge": {
      const lexical = p.lexical ?? /^lexical match (\d+)%/.exec(d)?.[1];
      if (c.code === "lexical_match" || lexical !== undefined) {
        // `judge`: there was a judge model, but it gave no score (call failed, out of time, or no score in its reply).
        return p.judge
          ? tx("{0} of the reference answer's key words (the AI model gave no score)", pctOf(c.score))
          : tx("{0} of the reference answer's key words (no AI model compared them)", pctOf(c.score));
      }
      const score = p.score ?? /^score (\d)\/5$/.exec(d)?.[1] ?? Math.round(c.score * 4) + 1;
      return tx("Score {0} of 5", score);
    }
    default:
      return null;
  }
}

async function evalRunDialog(runId) {
  const run = await api("GET", `/eval-runs/${runId}`);
  const failedFirst = [...run.results].sort((a, b) => Number(a.passed) - Number(b.passed));
  const change = (r) => {
    if (!r.previous) return null;
    if (r.previous.passed && !r.passed) return h("span", { class: "badge bad", text: tx("got worse") });
    if (!r.previous.passed && r.passed) return h("span", { class: "badge ok", text: tx("now passes") });
    const d = r.score - r.previous.score;
    return Math.abs(d) >= 0.05 ? h("span", { class: `badge ${d > 0 ? "ok" : "warn"}`, text: plural(Math.abs(Math.round(d * 100)), tx("{0}{1} pt", d > 0 ? "+" : "", Math.round(d * 100)), tx("{0}{1} pts", d > 0 ? "+" : "", Math.round(d * 100))) }) : null;
  };
  /** One check: its name with pass or fail, then what it found; the judge's own words stay as written. */
  const check = (c) => {
    const name = CHECKS[c.check ?? c.name] ?? (c.check ?? c.name).replace(/_/g, " ");
    // A judge that gave no score is said also when the key words were enough to pass.
    const problem = c.passed && !c.params?.judge ? null : checkProblem(c);
    // The judge's reason, or the start of its reply when it gave no score (params.reply).
    const reason = (c.check ?? c.name) !== "judge" ? null : c.detail && !/^(score \d\/5|lexical match)/.test(c.detail) ? c.detail : (c.params?.reply ?? null);
    return h(
      "span",
      { class: "row", style: "gap:4px" },
      h("span", { class: `badge ${c.passed ? "ok" : "bad"}`, text: `${c.passed ? "✓" : "✗"} ${name}` }),
      problem ? h("span", { text: problem }) : null,
      reason ? h("span", { class: "muted", dir: "auto", text: `“${reason}”` }) : null,
      !c.passed && !problem && c.detail ? technicalDetails(c.detail) : null,
    );
  };
  const regressions = run.results.filter((r) => r.previous?.passed && !r.passed).length;
  modal(
    tx("Run {0}", fmtDate(run.createdAt)),
    h(
      "div",
      {},
      h(
        "div",
        { class: "grid", style: "margin-bottom:12px" },
        ...[
          [tx("Passed"), `${fmtNumber(run.passed)}/${fmtNumber(run.total)}`],
          [tx("Score"), pctOf(run.score)],
          [tx("Got worse"), run.previousRunId ? fmtNumber(regressions) : "—"],
          [tx("Tokens"), fmtNumber(run.inputTokens + run.outputTokens)],
        ].map(([k, v]) => h("div", { class: "card stat" }, h("div", { class: "v", text: v }), h("div", { class: "k", text: k }))),
      ),
      h(
        "table",
        {},
        h(
          "tbody",
          {},
          failedFirst.map((r) =>
            h(
              "tr",
              {},
              h(
                "td",
                {},
                h("div", { class: "row" }, h("span", { class: `badge ${r.passed ? "ok" : "bad"}`, text: r.passed ? tx("pass") : tx("fail") }), h("strong", { dir: "auto", text: r.question }), change(r)),
                r.error
                  ? h("div", { class: "small bad", style: "margin-top:4px" }, tx("This question failed with an error."), technicalDetails(r.error))
                  : h("div", { class: "small clamp", dir: "auto", style: "margin-top:4px", text: r.answer }),
                h(
                  "div",
                  { class: "row small", style: "margin-top:4px" },
                  r.checks.map(check),
                  r.guardrail ? h("span", { class: "badge warn", text: tx("guardrail: {0}", GUARDRAIL_LABELS[r.guardrail] ?? r.guardrail) }) : null,
                  r.citations.length ? h("span", { class: "muted", text: tx("cites {0}", r.citations.map((c) => c.title).join(", ")) }) : null,
                ),
              ),
              h("td", { class: "small muted", style: "white-space:nowrap", text: `${pctOf(r.score)} · ${fmtDuration(r.latencyMs)}` }),
            ),
          ),
        ),
      ),
    ),
    { wide: true },
  );
}

/**
 * After the model that answers some assistants changed: their quality tests, to run again with a click each
 * (runs use model tokens, so nothing starts on its own). Resolves once the dialog is closed, or at once when
 * these assistants have no test with questions.
 */
export async function offerQualityRuns(assistantIds, intro) {
  const [assistants, suites] = await Promise.all([api("GET", "/assistants"), api("GET", "/evals").then((r) => r.items)]);
  const wanted = new Set(assistantIds);
  const list = suites.filter((s) => wanted.has(s.assistantId) && s.caseCount > 0);
  if (!list.length) return;
  const names = new Map(assistants.map((a) => [a.id, a.name]));
  const open = (s, text) => h("a", { class: "btn", href: `#/evals/${encodeURIComponent(s.id)}`, text });
  // A suite already running (started elsewhere meanwhile) needs no other run: its run is the one to open.
  const start = async (r) => {
    try {
      await api("POST", `/evals/${r.s.id}/runs`, {});
      r.link = open(r.s, tx("Started: open"));
    } catch (err) {
      if (err?.status !== 409 || err.details?.reason !== "already_running") throw err;
      r.link = open(r.s, tx("Already running: open"));
    }
    // The link takes the button's place, and its focus: a button taken away drops it to the page.
    const focused = document.activeElement === r.button;
    r.button.replaceWith(r.link);
    if (focused) r.link.focus();
    // A failure said on the line before (by Run all) no longer holds.
    r.msg.replaceChildren();
  };
  const rows = list.map((s) => {
    const r = { s, button: h("button", { class: "btn", type: "button", text: tx("Run") }), msg: h("div", { class: "small", "aria-live": "polite" }) };
    r.button.onclick = safely(() => start(r));
    r.li = h("li", {}, h("div", { class: "row" }, h("span", { dir: "auto", text: `${s.name} · ${names.get(s.assistantId) ?? ""}` }), r.button), r.msg);
    return r;
  });
  const all = h("button", { class: "btn primary", type: "button", text: tx("Run all") });
  // Each suite on its own: one that fails says why on its line, and the others still start.
  // safely() keeps it busy, and focused, while it runs; it is turned off once nothing is left to run, after giving
  // its focus to the first run started (a button turned off drops it to the page).
  all.onclick = safely(async () => {
    for (const r of rows) {
      if (!r.button.isConnected) continue;
      r.msg.replaceChildren();
      await start(r).catch((err) => r.msg.replaceChildren(errorNotice(err)));
    }
    if (rows.some((r) => r.button.isConnected)) return;
    if (document.activeElement === all) rows[0].link.focus();
    all.disabled = true;
  });
  const dlg = modal(
    tx("Run the quality tests again?"),
    h(
      "div",
      { class: "rerun" },
      h("p", { text: intro }),
      h("p", { class: "small muted", text: tx("Each run uses model tokens: nothing starts until you click.") }),
      h("ul", {}, rows.map((r) => r.li)),
      h("div", { class: "row end" }, all),
    ),
  );
  await new Promise((resolve) => dlg.addEventListener("close", resolve, { once: true }));
}
