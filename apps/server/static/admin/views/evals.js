// ------------------------------------------------------------------ evaluations
import { allowed } from "../lib/auth.js";
import { tx } from "../lib/i18n.js";
import { api, confirmAction, csv, errorText, field, fmtDate, h, lines, modal, notice } from "../lib/ui.js";
import { refreshLater, route } from "../lib/nav.js";
import { GUARDRAIL_LABELS } from "./insights.js";

const pctOf = (x) => (x === null || x === undefined ? "—" : `${Math.round(x * 100)}%`);
const RUN_STATUS = { queued: tx("queued"), failed: tx("failed"), cancelled: tx("cancelled") };
const runBadge = (r) =>
  r.status === "completed"
    ? h("span", { class: `badge ${r.passed === r.total ? "ok" : "warn"}`, text: tx("{0}/{1} passed", r.passed, r.total) })
    : h("span", { class: `badge${r.status === "failed" ? " bad" : ""}`, text: r.status === "running" ? tx("running {0}/{1}", r.completed, r.total) : (RUN_STATUS[r.status] ?? r.status) });
/** Expected behaviour of a case, as the API names it. */
const OUTCOMES = { answer: tx("Answer"), refuse: tx("Refuse"), handoff: tx("Hand off") };
/** Checks of a result, named like the expectations of a case. */
const CHECKS = { must_include: tx("Must include"), must_not_include: tx("Must not include"), sources: tx("Must cite"), outcome: tx("Expected behaviour"), judge: tx("Reference answer") };

export async function evals(main) {
  const id = location.hash.split(/[/?]/)[2];
  if (id) return evalSuite(main, id);
  const [suites, assistantsList] = await Promise.all([api("GET", "/evals"), api("GET", "/assistants")]);
  const names = new Map(assistantsList.map((a) => [a.id, a.name]));
  const canWrite = allowed("config:write");
  main.append(
    h("p", { class: "muted", text: tx("Test suites of real questions with what a good answer must contain. Run them after changing instructions, models, knowledge or guardrails to measure quality and catch regressions before visitors do.") }),
    canWrite ? h("div", { class: "row", style: "margin-bottom:12px" }, h("button", { class: "btn primary", text: tx("New suite"), onclick: () => suiteForm(null, assistantsList) })) : "",
    h(
      "div",
      { class: "card" },
      suites.items.length
        ? h(
            "table",
            {},
            h("thead", {}, h("tr", {}, [tx("Suite"), tx("Assistant"), tx("Cases"), tx("Last run"), tx("Score"), ""].map((x) => h("th", { text: x })))),
            h(
              "tbody",
              {},
              suites.items.map((x) =>
                h(
                  "tr",
                  {},
                  h("td", {}, h("strong", { text: x.name }), x.description ? h("div", { class: "small muted", text: x.description }) : null),
                  h("td", { class: "small", text: names.get(x.assistantId) ?? x.assistantId }),
                  h("td", { text: String(x.caseCount) }),
                  h("td", {}, x.lastRun ? runBadge(x.lastRun) : h("span", { class: "muted small", text: tx("never") }), x.lastRun ? h("div", { class: "small muted", text: fmtDate(x.lastRun.createdAt) }) : null),
                  h("td", { text: pctOf(x.lastRun?.score) }),
                  h("td", { class: "row" }, h("button", { class: "btn", text: tx("Open"), onclick: () => (location.hash = `#/evals/${x.id}`) })),
                ),
              ),
            ),
          )
        : h("p", { class: "muted", text: tx("No suites yet. Start with 10-20 questions visitors really ask (Insights lists them), each with a phrase the answer must contain.") }),
    ),
  );
}

function suiteForm(suite, assistantsList, done = () => route()) {
  const f = {
    name: h("input", { value: suite?.name ?? "", required: true, maxlength: 100 }),
    description: h("input", { value: suite?.description ?? "", maxlength: 1000 }),
    assistantId: h("select", {}, assistantsList.map((a) => h("option", { value: a.id, text: a.name }))),
  };
  if (suite) f.assistantId.value = suite.assistantId;
  const msg = h("div");
  const dlg = modal(
    suite ? tx("Edit suite") : tx("New evaluation suite"),
    h(
      "form",
      {
        onsubmit: async (e) => {
          e.preventDefault();
          try {
            const body = { name: f.name.value.trim(), description: f.description.value.trim(), assistantId: f.assistantId.value };
            const out = await api(suite ? "PATCH" : "POST", suite ? `/evals/${suite.id}` : "/evals", body);
            dlg.close();
            if (suite) done();
            else location.hash = `#/evals/${out.id}`;
          } catch (err) {
            msg.replaceChildren(notice(errorText(err), true));
          }
        },
      },
      field(tx("Name"), f.name),
      field(tx("Description"), f.description),
      field(tx("Assistant"), f.assistantId),
      msg,
      h("div", { class: "row" }, h("button", { class: "btn primary", type: "submit", text: suite ? tx("Save") : tx("Create") })),
    ),
  );
}

function caseForm(suiteId, c, done) {
  const f = {
    question: h("textarea", { value: c?.question ?? "", rows: 2, required: true, maxlength: 4000 }),
    expectedAnswer: h("textarea", { value: c?.expectedAnswer ?? "", rows: 3, placeholder: tx("Optional. A model judge scores the answer against it (1-5).") }),
    mustInclude: h("textarea", { value: (c?.mustInclude ?? []).join("\n"), rows: 2, placeholder: tx("One phrase per line") }),
    mustNotInclude: h("textarea", { value: (c?.mustNotInclude ?? []).join("\n"), rows: 2, placeholder: tx("One phrase per line") }),
    expectedSources: h("textarea", { value: (c?.expectedSources ?? []).join("\n"), rows: 2, placeholder: tx("URL, document id or part of a title, one per line") }),
    expectedOutcome: h("select", {}, h("option", { value: "", text: tx("Not checked") }), Object.entries(OUTCOMES).map(([v, t]) => h("option", { value: v, text: t }))),
    access: h("input", { value: (c?.access ?? []).join(", "), placeholder: tx("e.g. customers, staff") }),
    tags: h("input", { value: (c?.tags ?? []).join(", ") }),
    history: h("textarea", {
      value: (c?.history ?? []).map((t) => `${t.role === "user" ? "User" : "Assistant"}: ${t.content}`).join("\n"),
      rows: 3,
      placeholder: tx("Optional, for follow-up questions:\nUser: Do you ship to Canada?\nAssistant: Yes, in 5-7 days."),
    }),
  };
  f.expectedOutcome.value = c?.expectedOutcome ?? "";
  const msg = h("div");
  const dlg = modal(
    c ? tx("Edit case") : tx("Add case"),
    h(
      "form",
      {
        onsubmit: async (e) => {
          e.preventDefault();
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
            msg.replaceChildren(notice(errorText(err), true));
          }
        },
      },
      field(tx("Earlier conversation"), f.history, tx("Lines starting with User: or Assistant: (continuation lines join the turn above).")),
      field(tx("Question"), f.question),
      field(tx("Reference answer"), f.expectedAnswer),
      h("div", { class: "two" }, field(tx("Must include"), f.mustInclude), field(tx("Must not include"), f.mustNotInclude)),
      h("div", { class: "two" }, field(tx("Must cite"), f.expectedSources), field(tx("Expected behaviour"), f.expectedOutcome, tx("Refuse: blocked by a guardrail or refused by the model (a polite “I can only help with…” counts as an answer). Hand off: passed to a person."))),
      h("div", { class: "two" }, field(tx("Visitor access groups"), f.access, tx("Besides public; for restricted knowledge.")), field(tx("Tags"), f.tags)),
      msg,
      h("div", { class: "row" }, h("button", { class: "btn primary", type: "submit", text: c ? tx("Save") : tx("Add") })),
    ),
    { wide: true },
  );
}

/** "User: …" / "Assistant: …" lines into turns; other lines continue the previous turn. */
function parseHistory(text) {
  const turns = [];
  for (const line of text.split("\n")) {
    const m = /^\s*(user|visitor|assistant|ai)\s*:\s*(.*)$/i.exec(line);
    if (m) turns.push({ role: /^(user|visitor)$/i.test(m[1]) ? "user" : "assistant", content: m[2] });
    else if (turns.length && line.trim()) turns[turns.length - 1].content += `\n${line}`;
  }
  return turns.map((t) => ({ ...t, content: t.content.trim() })).filter((t) => t.content);
}

/** Paste JSON (an array), JSON Lines, or plain questions one per line. */
function parseCases(text) {
  const t = text.trim();
  if (!t) return [];
  if (t.startsWith("[")) return JSON.parse(t);
  return t
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => (l.startsWith("{") ? JSON.parse(l) : { question: l }));
}

function importCases(suiteId, done) {
  const area = h("textarea", { rows: 12, class: "mono", placeholder: 'How do I reset my password?\n{"question": "Do you ship to Canada?", "mustInclude": ["Canada"], "expectedOutcome": "answer"}' });
  const msg = h("div");
  const dlg = modal(
    tx("Import cases"),
    h(
      "form",
      {
        onsubmit: async (e) => {
          e.preventDefault();
          try {
            const cases = parseCases(area.value);
            if (!cases.length) throw new Error(tx("Nothing to import."));
            await api("POST", `/evals/${suiteId}/cases`, { cases });
            dlg.close();
            done();
          } catch (err) {
            msg.replaceChildren(notice(errorText(err), true));
          }
        },
      },
      h("p", { class: "muted small", text: tx("One question per line, JSON Lines, or a JSON array of cases (fields: question, expectedAnswer, mustInclude, mustNotInclude, expectedSources, expectedOutcome, access, tags). Up to 500 per suite.") }),
      area,
      msg,
      h("div", { class: "row" }, h("button", { class: "btn primary", type: "submit", text: tx("Import") })),
    ),
    { wide: true },
  );
}

/** Ask which suite to add a question to (from Insights). */
export async function addToSuite(question) {
  const suites = (await api("GET", "/evals")).items;
  if (!suites.length) {
    location.hash = "#/evals";
    return;
  }
  const select = h("select", {}, suites.map((x) => h("option", { value: x.id, text: x.name })));
  const q = h("textarea", { value: question, rows: 2 });
  const must = h("textarea", { rows: 2, placeholder: tx("One phrase per line (optional)") });
  const msg = h("div");
  const dlg = modal(
    tx("Add to evaluation suite"),
    h(
      "form",
      {
        onsubmit: async (e) => {
          e.preventDefault();
          try {
            await api("POST", `/evals/${select.value}/cases`, { cases: [{ question: q.value.trim(), mustInclude: lines(must.value) }] });
            dlg.close();
          } catch (err) {
            msg.replaceChildren(notice(errorText(err), true));
          }
        },
      },
      field(tx("Suite"), select),
      field(tx("Question"), q),
      field(tx("Must include"), must),
      msg,
      h("div", { class: "row" }, h("button", { class: "btn primary", type: "submit", text: tx("Add") })),
    ),
  );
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
  const target = h("select", {}, assistantsList.map((a) => h("option", { value: a.id, text: a.id === suite.assistantId ? tx("{0} (suite default)", a.name) : a.name })));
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
    try {
      await api("POST", `/evals/${id}/runs`, {
        judge: judge.checked,
        ...(target.value !== suite.assistantId ? { assistantId: target.value } : {}),
        ...(version.value ? { version: Number(version.value) } : {}),
      });
      reload();
    } catch (err) {
      runMsg.replaceChildren(notice(errorText(err), true));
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
    suite.description ? h("p", { class: "muted", text: suite.description }) : "",
    canWrite
      ? h(
          "div",
          { class: "card" },
          h("h2", { text: tx("Run") }),
          h("div", { class: "row" }, h("label", { class: "check" }, tx("Assistant"), target), h("label", { class: "check" }, tx("Version"), version), h("label", { class: "check" }, judge, tx("Score reference answers with a model judge")), h("button", { class: "btn primary", text: active ? tx("Running…") : tx("Run suite"), disabled: !!active || !cases.items.length, onclick: start }), active ? h("button", { class: "btn danger", text: tx("Cancel"), onclick: async () => { await api("POST", `/eval-runs/${active.id}/cancel`); reload(); } }) : null),
          h("p", { class: "muted small", text: tx("Runs answer every case like a visitor would (no conversations are stored; actions, MCP and page tools never run) and use model tokens. Pick an earlier version to check whether a change helped, or another assistant to compare a changed copy on the same cases.") }),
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
            h("thead", {}, h("tr", {}, [tx("When"), tx("Assistant"), tx("Result"), tx("Score"), tx("Tokens"), ""].map((x) => h("th", { text: x })))),
            h(
              "tbody",
              {},
              runs.items.map((r) =>
                h(
                  "tr",
                  {},
                  h("td", { class: "small", text: fmtDate(r.createdAt) }, h("div", { class: "muted", text: r.createdBy ?? "" })),
                  h("td", { class: "small", text: `${names.get(r.assistantId) ?? r.assistantId} v${r.assistantVersion}${r.pinnedVersion ? tx(" (saved version)") : ""}` }),
                  h("td", {}, runBadge(r), r.error ? h("div", { class: "small bad", text: r.error }) : null),
                  h("td", { text: pctOf(r.score) }),
                  h("td", { class: "small muted", text: `${r.inputTokens + r.outputTokens}` }),
                  h("td", { class: "row" }, h("button", { class: "btn", text: tx("Results"), onclick: () => evalRunDialog(r.id) })),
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
        h("h2", { text: tx("Cases ({0})", cases.items.length), style: "margin:0" }),
        canWrite
          ? h(
              "div",
              { class: "row" },
              h("button", { class: "btn primary", text: tx("Add case"), onclick: () => caseForm(id, null, reload) }),
              h("button", { class: "btn", text: tx("Import"), onclick: () => importCases(id, reload) }),
              h("button", { class: "btn", text: tx("Export"), onclick: () => saveJson(`${suite.name}.json`, cases.items.map(({ id: _i, createdAt: _c, updatedAt: _u, ...rest }) => rest)) }),
              h("button", { class: "btn", text: tx("Edit suite"), onclick: () => suiteForm(suite, assistantsList, reload) }),
              h("button", {
                class: "btn danger",
                text: tx("Delete suite"),
                onclick: async () => {
                  if (!(await confirmAction(tx("Delete \"{0}\" with its cases and runs?", suite.name), tx("Delete")))) return;
                  await api("DELETE", `/evals/${id}`);
                  location.hash = "#/evals";
                },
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
                  h("td", {}, h("div", { text: c.question }), h("div", { class: "row", style: "margin-top:4px" }, expectations(c))),
                  canWrite
                    ? h(
                        "td",
                        { class: "row" },
                        h("button", { class: "btn", text: tx("Edit"), onclick: () => caseForm(id, c, reload) }),
                        h("button", { class: "btn danger", text: tx("Delete"), onclick: async () => { await api("DELETE", `/evals/${id}/cases/${c.id}`); reload(); } }),
                      )
                    : null,
                ),
              ),
            ),
          )
        : h("p", { class: "muted", text: tx("No cases yet.") }),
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

async function evalRunDialog(runId) {
  const run = await api("GET", `/eval-runs/${runId}`);
  const failedFirst = [...run.results].sort((a, b) => Number(a.passed) - Number(b.passed));
  const change = (r) => {
    if (!r.previous) return null;
    if (r.previous.passed && !r.passed) return h("span", { class: "badge bad", text: tx("regression") });
    if (!r.previous.passed && r.passed) return h("span", { class: "badge ok", text: tx("fixed") });
    const d = r.score - r.previous.score;
    return Math.abs(d) >= 0.05 ? h("span", { class: `badge ${d > 0 ? "ok" : "warn"}`, text: tx("{0}{1} pts", d > 0 ? "+" : "", Math.round(d * 100)) }) : null;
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
          [tx("Passed"), `${run.passed}/${run.total}`],
          [tx("Score"), pctOf(run.score)],
          [tx("Regressions"), run.previousRunId ? String(regressions) : "—"],
          [tx("Tokens"), String(run.inputTokens + run.outputTokens)],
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
                h("div", { class: "row" }, h("span", { class: `badge ${r.passed ? "ok" : "bad"}`, text: r.passed ? tx("pass") : tx("fail") }), h("strong", { text: r.question }), change(r)),
                h("div", { class: "small clamp", style: "margin-top:4px", text: r.error ? tx("Error: {0}", r.error) : r.answer }),
                h(
                  "div",
                  { class: "row small", style: "margin-top:4px" },
                  r.checks.map((c) => h("span", { class: `badge ${c.passed ? "ok" : "bad"}`, title: c.detail ?? "", text: `${CHECKS[c.name] ?? c.name.replace(/_/g, " ")} ${Math.round(c.score * 100)}%${c.detail && !c.passed ? `: ${c.detail}` : ""}` })),
                  r.guardrail ? h("span", { class: "badge warn", text: tx("guardrail: {0}", GUARDRAIL_LABELS[r.guardrail] ?? r.guardrail) }) : null,
                  r.citations.length ? h("span", { class: "muted", text: tx("cites {0}", r.citations.map((c) => c.title).join(", ")) }) : null,
                ),
              ),
              h("td", { class: "small muted", style: "white-space:nowrap", text: `${pctOf(r.score)} · ${(r.latencyMs / 1000).toFixed(1)}s` }),
            ),
          ),
        ),
      ),
    ),
    { wide: true },
  );
}

