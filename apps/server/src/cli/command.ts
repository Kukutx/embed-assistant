/**
 * The command that started this tool, to name it in its hints: `pnpm seed` in a source checkout,
 * `node dist/cli/seed.js` on an installed server, where there is no pnpm.
 */
import { relative, sep } from "node:path";

/** `script`: the package script's name (`seed`); the file run is read from `argv`, relative to `cwd`. */
export function commandName(script: string, argv: readonly string[] = process.argv, env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): string {
  // Started by the package script (pnpm seed, or pnpm --filter … seed).
  if (env.npm_lifecycle_event === script) return `pnpm ${script}`;
  const file = argv[1];
  if (!file) return `node dist/cli/${script}.js`;
  const path = relative(cwd, file).split(sep).join("/") || file;
  return `${file.endsWith(".ts") ? "tsx" : "node"} ${/\s/.test(path) ? `"${path}"` : path}`;
}
