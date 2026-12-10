// `pnpm deploy` copies packages from the store without the fixes pnpm applied at install (patchedDependencies in
// pnpm-workspace.yaml, files in patches/). The Docker build runs this from the workspace root to copy each patched
// package of the install onto the copy the deployed server resolves.
// usage: node scripts/copy-patched.mjs <dir that resolves the installed packages> <deployed dir>
import { cpSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve, sep } from "node:path";

const [from, to] = process.argv.slice(2);
if (!from || !to) throw new Error("usage: node scripts/copy-patched.mjs <dir that resolves the installed packages> <deployed dir>");

/** The package names of `patchedDependencies` in pnpm-workspace.yaml: its keys without their version. */
function patchedPackages(yaml) {
  const names = [];
  let inside = false;
  for (const line of yaml.split(/\r?\n/)) {
    if (/^\S/.test(line)) inside = /^patchedDependencies:\s*$/.test(line);
    else if (inside) {
      const key = /^\s+(?:'([^']+)'|"([^"]+)"|([^\s#'"][^:]*?))\s*:/.exec(line);
      if (key) names.push((key[1] ?? key[2] ?? key[3]).replace(/(?<=.)@[^@/]*$/, ""));
    }
  }
  return names;
}

/** The folder of package `name` as Node resolves it from `dir`: the real one, behind pnpm's links. */
function packageRoot(name, dir) {
  const require = createRequire(resolve(dir, "noop.js"));
  let file;
  try {
    file = require.resolve(`${name}/package.json`);
  } catch {
    // A package whose `exports` leave out package.json.
    file = require.resolve(name);
  }
  const tail = join("node_modules", name);
  const at = file.lastIndexOf(tail + sep);
  if (at < 0) throw new Error(`${name}: ${file} is not inside node_modules/${name}`);
  return file.slice(0, at + tail.length);
}

const names = patchedPackages(readFileSync("pnpm-workspace.yaml", "utf8"));
const patches = readdirSync("patches").filter((f) => f.endsWith(".patch"));
// A patch this reader does not see would be deployed unapplied: stop instead.
if (names.length !== patches.length) throw new Error(`patches/ has ${patches.length} patches, patchedDependencies lists ${names.length} packages`);
for (const name of names) {
  const source = packageRoot(name, from);
  const target = packageRoot(name, to);
  if (source === target) throw new Error(`${name}: the deployed copy is the installed one (${source})`);
  rmSync(target, { recursive: true, force: true });
  cpSync(source, target, { recursive: true, verbatimSymlinks: true });
  console.log(`patched ${name} copied to ${target}`);
}
