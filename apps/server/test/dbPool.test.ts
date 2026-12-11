// The pool never reads a missing address as the local PostgreSQL: a test run without TEST_DATABASE_URL must not reach it.
import { expect, it } from "vitest";
import { createSql } from "../src/db/pool.js";

it("refuses a missing or non-postgres address instead of connecting to the local PostgreSQL", () => {
  for (const url of [undefined, "", "   ", "localhost", "127.0.0.1:5432/m_ai_a", "mysql://nobody@127.0.0.1/none"]) {
    expect(() => createSql(url as unknown as string, 1), String(url)).toThrow("createSql needs a postgres:// or postgresql:// address");
  }
});

it("takes postgres:// and postgresql:// addresses, with spaces around as the configuration does (it connects only at the first query)", async () => {
  for (const url of ["postgres://nobody@127.0.0.1:1/none", "POSTGRESQL://nobody@127.0.0.1:1/none", " postgres://nobody@127.0.0.1:1/none\n"]) {
    const sql = createSql(url, 1);
    await sql.end();
  }
});
