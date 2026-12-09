#!/usr/bin/env node
// Renames the project embed-assistant to m-ai-a (internal short name ea to ga) by the rules in rules.json.
// Old names stay only where a keep entry protects them (the compatibility aliases) or in history (keep scopes).
// Safe to run again: a second run changes nothing; on a branch that adds old names, a run converts them.
//
//   node scripts/rename/rename.mjs --dry-run     list the planned moves and edits, change nothing
//   node scripts/rename/rename.mjs               apply them (moves with git mv); needs a clean working tree
//   node scripts/rename/rename.mjs --check       like --dry-run, but exit 2 when anything would change
//   add --report for the counts of INVENTORY.md (Markdown), --quiet to list only the summary,
//   --held to list every match a keep entry held back (by default: all but the broad rules' long lists)
//
// It stops without writing when a rule would change a protected (keep) name, when a rule targets one,
// when a file holds more matches of a keep entry than its count, or when an old name is left that no keep
// entry or keep scope explains (--allow-unclassified to list them only).
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const args = new Set(process.argv.slice(2));
for (const a of args) {
  if (!["--dry-run", "--check", "--report", "--quiet", "--held", "--allow-unclassified"].includes(a)) {
    console.error(`unknown option ${a}`);
    process.exit(1);
  }
}
const dryRun = args.has("--dry-run") || args.has("--check");
const here = dirname(fileURLToPath(import.meta.url));
const git = (...a) => execFileSync("git", a, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: here, encoding: "utf8" }).trim();
const fail = (msg) => {
  console.error(`rename: ${msg}`);
  process.exit(1);
};

// ------------------------------------------------------------------ rules
/** A glob (`**`, `*`, `?`, `{a,b}`) as a regular expression over repository paths with `/`. */
function globRe(glob) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*") {
      const slash = glob[i + 2] === "/";
      re += slash ? "(?:.*/)?" : ".*";
      i += slash ? 2 : 1;
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else if (c === "{") {
      const end = glob.indexOf("}", i);
      if (end < 0) fail(`file glob ${JSON.stringify(glob)}: "{" without "}"`);
      re +=`(?:${glob.slice(i + 1, end).split(",").map((s) => s.replace(/[.+^$()|[\]\\]/g, "\\$&")).join("|")})`;
      i = end;
    } else re += c.replace(/[.+^$()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}
const anyGlob = (globs = []) => {
  const res = globs.map(globRe);
  return (path) => res.some((r) => r.test(path));
};
const compile = (entry, where) => {
  if (typeof entry.pattern !== "string" || !entry.pattern) fail(`${where} ${entry.id}: no pattern`);
  try {
    return new RegExp(entry.pattern, `g${(entry.flags ?? "").replace("g", "")}`);
  } catch (err) {
    return fail(`${where} ${entry.id}: ${err.message}`);
  }
};

const R = JSON.parse(readFileSync(join(here, "rules.json"), "utf8"));
const ids = new Set();
for (const e of [...R.keep, ...R.rules, ...R.moves, ...R.keepScopes]) {
  if (!e.id || ids.has(e.id)) fail(`missing or repeated id ${e.id}`);
  if (!e.why) fail(`${e.id}: say why`);
  ids.add(e.id);
}
const skipped = anyGlob(R.skip.flatMap((s) => s.files));
const scopes = new Map(R.keepScopes.map((s) => [s.id, anyGlob(s.files)]));
const scopeOf = (path) => R.keepScopes.find((s) => scopes.get(s.id)(path))?.id;
const inScope = (e) => {
  const inc = e.files ? anyGlob(e.files) : () => true;
  const exc = anyGlob(e.exclude);
  for (const s of e.excludeScopes ?? []) if (!scopes.has(s)) fail(`${e.id}: unknown keep scope ${s}`);
  return (path) => inc(path) && !exc(path) && !(e.excludeScopes ?? []).some((s) => scopes.get(s)(path));
};
// A keep entry holds an old name only on the lines its "line" pattern marks (the alias's own lines, which say
// so in a comment), and at most "count" times per file: an old name added elsewhere, even next to an alias, is
// renamed, and one copied onto a marked line stops the run.
const keep = R.keep.map((k) => {
  if (typeof k.line !== "string" || !k.line || !k.count || typeof k.count !== "object") fail(`keep ${k.id}: give "line" (what marks its lines) and "count" (its matches per file)`);
  let line;
  try {
    line = new RegExp(k.line);
  } catch (err) {
    fail(`keep ${k.id}: line: ${err.message}`);
  }
  return { ...k, re: compile(k, "keep"), line, applies: inScope(k) };
});
/** A keep entry's matches in a text: only those on a line its "line" pattern marks. */
const matchesOf = (k, text) =>
  [...text.matchAll(k.re)].filter((m) => {
    if (!m[0]) return false;
    const end = text.indexOf("\n", m.index);
    return k.line.test(text.slice(text.lastIndexOf("\n", m.index - 1) + 1, end < 0 ? text.length : end));
  });
// A rule with "enabled": false is kept in the table for later and not run (its "why" says when to switch it on).
const disabled = R.rules.filter((r) => r.enabled === false);
const rules = R.rules
  .filter((r) => r.enabled !== false)
  .map((r) => {
    if (typeof r.replace !== "string") fail(`rule ${r.id}: no replace`);
    return { ...r, re: compile(r, "rule"), applies: inScope(r) };
  });
const oldNames = new RegExp(R.oldNames, "g");

// A rule may not target a protected name: its whole pattern matching a keep example means it was written to rename it.
for (const r of rules) {
  const whole = new RegExp(`^(?:${r.pattern})$`, (r.flags ?? "").replace("g", ""));
  for (const k of keep) for (const ex of k.examples ?? []) if (whole.test(ex)) fail(`rule ${r.id} would rename ${JSON.stringify(ex)}, protected by ${k.id}: ${k.why}`);
}

// ------------------------------------------------------------------ files
const listed = git("ls-files", "-z", "--cached", "--others", "--exclude-standard").split("\0").filter(Boolean);
const files = [...new Set(listed)].filter((f) => existsSync(join(root, f)) && !skipped(f)).sort();

const moves = [];
for (const m of R.moves) {
  const under = files.filter((f) => f === m.from || f.startsWith(`${m.from}/`));
  if (!under.length) continue; // done already
  if (files.some((f) => f === m.to || f.startsWith(`${m.to}/`))) fail(`move ${m.id}: both ${m.from} and ${m.to} exist`);
  moves.push({ ...m, count: under.length });
}
const newPath = (f) => {
  for (const m of moves) if (f === m.from || f.startsWith(`${m.from}/`)) return m.to + f.slice(m.from.length);
  return f;
};

/** Spans of every keep match that applies to the file, merged. */
function protectedSpans(text, path) {
  const spans = [];
  for (const k of keep) {
    if (!k.applies(path)) continue;
    for (const m of matchesOf(k, text)) spans.push([m.index, m.index + m[0].length]);
  }
  spans.sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const s of spans) {
    const last = merged.at(-1);
    if (last && s[0] <= last[1]) last[1] = Math.max(last[1], s[1]);
    else merged.push([...s]);
  }
  return merged;
}
// Placeholders: private-use characters, which no rule pattern matches (not \w, not a letter or digit).
const token = (i) => `${[...String(i)].map((d) => String.fromCharCode(0xe010 + Number(d))).join("")}`;
function mask(text, path) {
  const spans = protectedSpans(text, path);
  let out = "";
  let at = 0;
  spans.forEach(([s, e], i) => {
    out += text.slice(at, s) + token(i);
    at = e;
  });
  out += text.slice(at);
  const saved = spans.map(([s, e]) => text.slice(s, e));
  const unmask = (masked) => {
    saved.forEach((_, i) => {
      if (masked.split(token(i)).length !== 2) throw new Error(`a rule changed the protected text ${JSON.stringify(saved[i])}`);
    });
    return masked.replace(/([-]+)/g, (_, d) => saved[Number([...d].map((c) => c.charCodeAt(0) - 0xe010).join(""))]);
  };
  return { masked: out, unmask };
}
const keepMatches = (text, path) => {
  const all = new Map();
  for (const k of keep) if (k.applies(path)) all.set(k.id, matchesOf(k, text).map((m) => m[0]));
  return all;
};

// ------------------------------------------------------------------ plan
const edits = []; // { path, from, rule, count }
const changed = new Map(); // newPath -> { from, before, after }
const problems = [];
const held = []; // { rule, by: keep ids, where, text }
const ruleHits = new Map(rules.map((r) => [r.id, 0]));
const keepCounts = new Map(keep.map((k) => [k.id, new Map()]));
const scopeCounts = new Map(R.keepScopes.map((s) => [s.id, new Map()]));
const unclassified = [];
/** Where a file is, for the counts: apps/server/src, packages/widget, deploy/helm, docs/guide, e2e, (root)... */
const area = (p) => {
  const parts = p.split("/");
  if (parts.length === 1) return "(root)";
  if (parts[0] === "apps" && parts.length > 3) return parts.slice(0, 3).join("/");
  if (["apps", "packages", "deploy"].includes(parts[0]) || (parts[0] === "docs" && parts[1] === "guide")) return parts.slice(0, 2).join("/");
  return parts[0];
};
const bump = (map, key, n = 1) => map.set(key, (map.get(key) ?? 0) + n);

for (const from of files) {
  const path = newPath(from);
  const buf = readFileSync(join(root, from));
  if (buf.includes(0)) continue; // binary
  const before = buf.toString("utf8");
  if (!Buffer.from(before, "utf8").equals(buf)) continue; // not UTF-8: never rewritten
  let text = before;
  for (const r of rules) {
    if (!r.applies(path)) continue;
    if (r.unless && text.includes(r.unless)) continue;
    // A file that already holds the placeholder characters could not be unmasked safely.
    if (/[-]/.test(text)) {
      problems.push(`${path}: holds U+E010 to U+E019, the characters the masking uses: change this file by hand`);
      break;
    }
    const { masked, unmask } = mask(text, path);
    const count = [...masked.matchAll(r.re)].length;
    // Matches a keep entry held back, so a keep pattern that is too wide shows up in the plan.
    const spans = protectedSpans(text, path);
    for (const m of text.matchAll(r.re)) {
      if (!m[0] || !spans.some(([s, e]) => m.index < e && m.index + m[0].length > s)) continue;
      const by = keep.filter((k) => k.applies(path) && matchesOf(k, text).some((x) => m.index < x.index + x[0].length && m.index + m[0].length > x.index)).map((k) => k.id);
      held.push({ rule: r.id, by, where: `${path}:${text.slice(0, m.index).split("\n").length}`, text: m[0] });
    }
    if (!count) continue;
    try {
      text = unmask(masked.replace(r.re, r.replace));
    } catch (err) {
      problems.push(`${path}: rule ${r.id}: ${err.message}`);
      continue;
    }
    edits.push({ path, from, rule: r.id, count });
    bump(ruleHits, r.id, count);
  }
  // Each protected match of the original must still be there.
  const was = keepMatches(before, path);
  const now = keepMatches(text, path);
  for (const [id, list] of was) {
    const left = [...(now.get(id) ?? [])];
    for (const m of list) {
      const i = left.indexOf(m);
      if (i < 0) problems.push(`${path}: protected ${JSON.stringify(m)} (${id}) would change`);
      else left.splice(i, 1);
    }
    if (list.length) bump(keepCounts.get(id), area(from), list.length);
    // More than the entry counts: an old name copied onto an alias line, or a new alias not counted yet.
    const max = keep.find((k) => k.id === id).count[path] ?? 0;
    if (list.length > max) problems.push(`${path}: ${list.length} matches of keep ${id}, at most ${max} expected: rename the extra old names, or count a new alias in rules.json`);
  }
  // Old names left must be explained by a keep entry or a keep scope.
  const scope = scopeOf(path);
  const spans = protectedSpans(text, path);
  for (const m of text.matchAll(oldNames)) {
    if (scope) {
      bump(scopeCounts.get(scope), area(from));
      continue;
    }
    if (spans.some(([s, e]) => m.index >= s && m.index + m[0].length <= e)) continue;
    const line = text.slice(0, m.index).split("\n").length;
    unclassified.push(`${path}:${line}: ${text.split("\n")[line - 1].trim().slice(0, 160)}`);
  }
  if (text !== before || path !== from) changed.set(path, { from, before, after: text });
}

// ------------------------------------------------------------------ output
/** Changed lines of one file: pairs when the line count is equal, else around the inserted lines. */
function lineEdits(a, b) {
  const x = a.split("\n");
  const y = b.split("\n");
  const out = [];
  if (x.length === y.length) {
    x.forEach((l, i) => l !== y[i] && out.push({ line: i + 1, del: [l], add: [y[i]] }));
    return out;
  }
  // Longest common subsequence of lines (only files whose line count changes: a few, short).
  const n = x.length;
  const m = y.length;
  const L = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = x[i] === y[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  let i = 0;
  let j = 0;
  let cur = null;
  const flush = () => cur && (out.push(cur), (cur = null));
  while (i < n || j < m) {
    if (i < n && j < m && x[i] === y[j]) {
      flush();
      i++;
      j++;
    } else if (j < m && (i >= n || L[i][j + 1] >= L[i + 1][j])) {
      cur ??= { line: i + 1, del: [], add: [] };
      cur.add.push(y[j++]);
    } else {
      cur ??= { line: i + 1, del: [], add: [] };
      cur.del.push(x[i++]);
    }
  }
  flush();
  return out;
}

const quiet = args.has("--quiet");
const totalEdits = edits.reduce((s, e) => s + e.count, 0);
if (!quiet && !args.has("--report")) {
  for (const m of moves) console.log(`move  ${m.from}/ -> ${m.to}/  (${m.count} files, ${m.id})`);
  for (const [path, c] of changed) {
    const rulesHere = edits.filter((e) => e.path === path).map((e) => `${e.rule}×${e.count}`);
    if (c.before === c.after) continue;
    console.log(`\n${path}${c.from !== path ? `  (was ${c.from})` : ""}  [${rulesHere.join(", ")}]`);
    for (const h of lineEdits(c.before, c.after)) {
      h.del.forEach((l) => console.log(`  ${String(h.line).padStart(5)} - ${l.trimEnd()}`));
      h.add.forEach((l) => console.log(`  ${" ".repeat(5)} + ${l.trimEnd()}`));
    }
  }
  // What the keep entries held back: every match for the narrow rules, a count for the broad ones (all with --held).
  if (held.length) console.log("\nHeld back by keep entries (left as they are):");
  for (const r of rules) {
    const mine = held.filter((h) => h.rule === r.id);
    if (!mine.length) continue;
    const byKeep = new Map();
    for (const h of mine) bump(byKeep, h.by.join("+"));
    console.log(`  ${r.id}: ${mine.length} (${[...byKeep].map(([k, n]) => `${k} ${n}`).join(", ")})`);
    if (mine.length <= 20 || args.has("--held")) mine.forEach((h) => console.log(`      ${h.where}  ${h.text}  [${h.by.join(", ")}]`));
  }
  console.log("");
}

const zero = rules.filter((r) => !ruleHits.get(r.id)).map((r) => r.id);
if (args.has("--report")) {
  const fmt = (map) => [...map].sort((a, b) => b[1] - a[1]).map(([a, n]) => `${a} ${n}`).join(", ");
  const areasOf = (id) => {
    const m = new Map();
    for (const e of edits) if (e.rule === id) bump(m, area(e.from), e.count);
    return m;
  };
  console.log("| Rule | Changes | Files | By area |\n|---|---:|---:|---|");
  for (const r of rules) {
    const fileCount = new Set(edits.filter((e) => e.rule === r.id).map((e) => e.path)).size;
    console.log(`| ${r.id} | ${ruleHits.get(r.id)} | ${fileCount} | ${fmt(areasOf(r.id))} |`);
  }
  for (const m of moves) console.log(`| move ${m.id} | ${m.count} files | | ${m.from}/ to ${m.to}/ |`);
  console.log("\n| Keep entry | Matches | By area |\n|---|---:|---|");
  for (const k of keep) {
    const c = keepCounts.get(k.id);
    console.log(`| ${k.id} | ${[...c.values()].reduce((s, n) => s + n, 0)} | ${fmt(c)} |`);
  }
  console.log("\n| Rule | Held back by keep entries |\n|---|---|");
  for (const r of rules) {
    const byKeep = new Map();
    for (const h of held) if (h.rule === r.id) bump(byKeep, h.by.join("+"));
    if (byKeep.size) console.log(`| ${r.id} | ${fmt(byKeep)} |`);
  }
  console.log("\n| Keep scope | Old names left | By area |\n|---|---:|---|");
  for (const s of R.keepScopes) {
    const c = scopeCounts.get(s.id);
    console.log(`| ${s.id} | ${[...c.values()].reduce((a, n) => a + n, 0)} | ${fmt(c)} |`);
  }
  console.log("");
}

console.log(`${dryRun ? "planned" : "applied"}: ${moves.length} move(s), ${totalEdits} edit(s) in ${new Set(edits.map((e) => e.path)).size} file(s)`);
for (const id of zero) console.log(`note: rule ${id} matched nothing (already applied, or the text moved on main: check it)`);
for (const r of disabled) console.log(`note: rule ${r.id} is switched off: ${r.why}`);
if (unclassified.length) {
  console.log(`\n${unclassified.length} old name(s) left that no keep entry or keep scope explains:`);
  unclassified.forEach((u) => console.log(`  ${u}`));
}
if (problems.length) {
  console.error(`\nstopped, nothing written:\n${problems.map((p) => `  ${p}`).join("\n")}`);
  process.exit(1);
}
if (unclassified.length && !args.has("--allow-unclassified")) {
  console.error("\nstopped, nothing written: classify them in rules.json (a rule, a keep entry or a keep scope)");
  process.exit(1);
}
if (dryRun) process.exit(args.has("--check") && (moves.length || totalEdits) ? 2 : 0);

// ------------------------------------------------------------------ apply
if (git("status", "--porcelain").trim()) fail("the working tree has changes: commit or stash them first, so the rename is one reviewable diff");
for (const m of moves) {
  git("mv", m.from, m.to);
  console.log(`moved ${m.from} -> ${m.to}`);
}
for (const [path, c] of changed) if (c.before !== c.after) writeFileSync(join(root, path), c.after);
console.log("done: review with git diff --stat, then run the checks (INVENTORY.md)");
