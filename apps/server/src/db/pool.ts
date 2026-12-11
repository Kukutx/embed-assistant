import postgres from "postgres";

export type Sql = postgres.Sql<{}>;

export function createSql(url: string, max: number): Sql {
  // The driver reads a missing or other address as the local PostgreSQL (127.0.0.1:5432): never connect there by mistake.
  if (typeof url !== "string" || !/^postgres(ql)?:\/\//i.test(url.trim())) throw new Error("createSql needs a postgres:// or postgresql:// address");
  return postgres(url, {
    max,
    idle_timeout: 30,
    connect_timeout: 10,
    onnotice: () => {},
    // Keep timestamps as Date objects; JSON columns parsed automatically.
    transform: { undefined: null },
    // Type parameters on the client as v3 did (Date as timestamptz, arrays by element).
    infer: true,
    // Servers before 1.0.45 kept the driver's default name, "postgres.js": see ops/rotateSecrets.ts, olderServers.
    connection: { application_name: process.env.PGAPPNAME || "m-ai-a" },
  });
}
