import { join } from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate as applyMigrations } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";

export type Database = ReturnType<typeof connect>;

/** Gives up on a connection or a query after `timeLimit` milliseconds, so no request can hang. */
export function connect(url: string, timeLimit = 5_000) {
  const pool = new pg.Pool({
    connectionString: url,
    connectionTimeoutMillis: timeLimit,
    query_timeout: timeLimit,
  });
  // Without this, a Postgres restart would crash us. The pool replaces lost connections itself.
  pool.on("error", (error) => console.error("Lost an idle Postgres connection:", error.message));
  // The same for one that a transaction is using. The transaction gets the error by itself.
  pool.on("connect", (client) => client.on("error", () => {}));
  return drizzle({ client: pool });
}

/**
 * Does several things in Postgres, or none of them. The library's own `transaction` loses a
 * connection for good if its first step fails. After ten of those, none would be left.
 */
export async function inTransaction<T>(db: Database, work: (tx: Database) => Promise<T>) {
  const client = await db.$client.connect();
  let failure: Error | undefined;
  try {
    await client.query("BEGIN");
    const result = await work(drizzle({ client }) as unknown as Database);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    failure = error as Error;
    throw error;
  } finally {
    // Closes the connection after a failure. That also undoes what was begun.
    client.release(failure);
  }
}

/** Brings the tables up to date. Safe to run again. */
export function migrate(db: Database) {
  return applyMigrations(db, { migrationsFolder: join(import.meta.dirname, "../migrations") });
}
