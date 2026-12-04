import { loadConfig } from "../config.js";
import { createSql } from "../db/pool.js";
import { exitOnDatabaseProblem, prepareDatabase } from "../db/startup.js";

const cfg = loadConfig();
const sql = createSql(cfg.DATABASE_URL, 1);
try {
  const applied = await prepareDatabase(sql, cfg.DATABASE_URL, console.warn).catch(exitOnDatabaseProblem);
  console.log(applied.length ? `Applied: ${applied.join(", ")}` : "Database is up to date.");
} finally {
  await sql.end({ timeout: 5 });
}
