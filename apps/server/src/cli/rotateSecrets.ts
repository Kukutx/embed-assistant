/**
 * Re-encrypt stored secrets with the current SECRET_KEY (and the salt of 1.0.45).
 *
 *   SECRET_KEY=<new> SECRET_KEY_PREVIOUS=<old> node dist/cli/rotateSecrets.js [--dry-run]
 *
 * Going back to a version before 1.0.45: once no 1.0.45 server runs, move the stored secrets back
 * under the salt those versions read (a 1.0.45 server started again moves them forward):
 *
 *   node dist/cli/rotateSecrets.js --before-1.0.45
 */
import { loadConfigOrExit } from "../config.js";
import { createSql } from "../db/pool.js";
import { deriveKey, keyring } from "../lib/crypto.js";
import { moveSecretsSalt, rotateSecrets } from "../ops/rotateSecrets.js";

const cfg = loadConfigOrExit();
const dryRun = process.argv.includes("--dry-run");
const back = process.argv.includes("--before-1.0.45");
if (dryRun && back) {
  console.error("--before-1.0.45 has no dry run");
  process.exit(2);
}
const sql = createSql(cfg.DATABASE_URL, 1);
const key = keyring(
  deriveKey(cfg.SECRET_KEY, "widget-secret-encryption"),
  cfg.SECRET_KEY_PREVIOUS.map((k) => deriveKey(k, "widget-secret-encryption")),
);
try {
  if (back) {
    for (const m of await moveSecretsSalt(sql, key, "old")) console.log(`${m.table}.${m.column}: ${m.moved} moved back`);
    console.log("Done. Versions before 1.0.45 read the stored secrets again: start one now.");
  } else {
    const report = await rotateSecrets(sql, key, { dryRun });
    for (const r of report) {
      console.log(`${r.table}.${r.column}: ${r.total} stored, ${r.rotated} ${dryRun ? "to re-encrypt" : "re-encrypted"}${r.unreadable ? `, ${r.unreadable} UNREADABLE with the configured keys` : ""}`);
    }
    const unreadable = report.reduce((n, r) => n + r.unreadable, 0);
    if (unreadable) {
      console.error("Some values could not be decrypted: add the key that wrote them to SECRET_KEY_PREVIOUS and run again.");
      process.exitCode = 2;
    } else if (!dryRun) {
      console.log("Done. Every stored secret now uses SECRET_KEY. Remove SECRET_KEY_PREVIOUS once sessions signed with it have expired.");
    }
  }
} finally {
  await sql.end({ timeout: 5 });
}
