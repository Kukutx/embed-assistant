/**
 * Recovery of console accounts, on the server (see ops/consoleAccess.ts):
 *
 *   node dist/cli/consoleAccess.js <list|password-link|reset-second-factor|unlock> --tenant <id> [--email <e-mail>]
 */
import { hostname, userInfo } from "node:os";
import { createInterface } from "node:readline/promises";
import { loadConfigOrExit } from "../config.js";
import { backgroundIdle } from "../lib/background.js";
import { createLogger } from "../lib/log.js";
import { consoleAccess } from "../ops/consoleAccess.js";
import { createServices } from "../services.js";

const cfg = loadConfigOrExit();
const s = createServices(cfg, { log: createLogger(cfg.LOG_LEVEL === "info" ? "warn" : cfg.LOG_LEVEL) });
const rl = createInterface({ input: process.stdin, output: process.stdout });
const who = (() => {
  try {
    return `${userInfo().username}@${hostname()}`;
  } catch {
    return `unknown@${hostname()}`;
  }
})();
let code = 1;
try {
  code = await consoleAccess(
    process.argv.slice(2),
    { interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY), ask: (q) => rl.question(q), print: (l) => console.log(l), who },
    s,
  );
  // Notices (a reset's e-mail) go out before the process ends.
  await backgroundIdle();
} catch (err) {
  console.error(`console-access failed: ${(err as Error).message}`);
} finally {
  rl.close();
  await s.executor.shutdown(1000);
  await s.passwords.close();
  await s.sql.end({ timeout: 5 });
}
// The services' timers and pools would keep the process alive.
process.exit(code);
