import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, test } from "vitest";
import { inTransaction } from "./database.ts";
import { teams } from "./schema.ts";
import { createTestDatabase } from "./testing.ts";

let database: Awaited<ReturnType<typeof createTestDatabase>>;

beforeAll(async () => {
  database = await createTestDatabase();
});
afterAll(() => database.drop());

const countTeams = async () => (await database.db.select().from(teams)).length;

test("does everything, or nothing", async () => {
  const { db } = database;
  const before = await countTeams();
  const made = await inTransaction(db, (tx) => tx.insert(teams).values({}).returning());
  expect(made).toHaveLength(1);
  const fails = inTransaction(db, async (tx) => {
    await tx.insert(teams).values({});
    await tx.execute(sql`SELECT 1 / 0`);
  });
  await expect(fails).rejects.toThrow();
  expect(await countTeams()).toBe(before + 1);
});

test("gives every connection back, also when Postgres fails at the first step", async () => {
  const { db } = database;
  const pool = db.$client;
  // Ends each connection the moment it is handed out, as a restart of Postgres would.
  const cut = (client: { connection?: { stream: { destroy: () => void } } }) =>
    client.connection?.stream.destroy();
  pool.on("acquire", cut);
  // One more than there are.
  for (let one = 0; one <= pool.options.max; one++) {
    await expect(inTransaction(db, countTeams)).rejects.toThrow();
  }
  pool.off("acquire", cut);
  expect(await inTransaction(db, async () => "works again")).toBe("works again");
});
