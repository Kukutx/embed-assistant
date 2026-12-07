import { loadConfigOrExit } from "../config.js";
import { createSql } from "../db/pool.js";
import { debugLevel, exitOnDatabaseProblem, prepareDatabase } from "../db/startup.js";

const cfg = loadConfigOrExit();
const sql = createSql(cfg.DATABASE_URL, 1);
try {
  const applied = await prepareDatabase(sql, cfg.DATABASE_URL, console.warn).catch((err: unknown) => exitOnDatabaseProblem(err, debugLevel(cfg.LOG_LEVEL)));
  console.log(applied.length ? `Applied: ${applied.join(", ")}` : "Database is up to date.");
} finally {
  await sql.end({ timeout: 5 });
}
