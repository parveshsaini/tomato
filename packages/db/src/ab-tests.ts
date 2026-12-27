import { and, desc, eq, inArray, isNull, type SQL, sql } from "drizzle-orm";
import type { Database } from "./database.ts";
import { abTests, routes, traces } from "./schema.ts";
import { isAnswered } from "./stats.ts";

/** Splits a route between two models. Nothing comes back if the route has a test running already. */
export async function startAbTest(db: Database, test: typeof abTests.$inferInsert) {
  // Every team has this route, but not every team has a row for it.
  if (test.route === "default") {
    const row = { teamId: test.teamId, name: "default", policy: "cheapest" } as const;
    await db.insert(routes).values(row).onConflictDoNothing();
  }
  const [started] = await db
    .insert(abTests)
    .values(test)
    .onConflictDoNothing()
    .returning({ id: abTests.id });
  return started;
}

/** Sends everyone back to what the route prefers. False if the team has no such test running. */
export async function endAbTest(db: Database, { teamId, id }: { teamId: string; id: string }) {
  const ended = await db
    .update(abTests)
    .set({ endedAt: sql`now()` })
    .where(and(eq(abTests.id, id), eq(abTests.teamId, teamId), isNull(abTests.endedAt)));
  return ended.rowCount === 1;
}

type Numbers = {
  /** Those for which we asked a model. What a limit or a blocked topic stopped isn't here. */
  requests: number;
  /** By the option's own model. */
  answered: number;
  /** By another model, because the option's own failed. */
  fellBack: number;
  /** By nobody. */
  failed: number;
  /** Of the answers of its own model. A stand-in would make the option look better or worse. */
  p50Ms: number | null;
  p95Ms: number | null;
  averageMicroInr: number | null;
};

const none: Numbers = {
  ...{ requests: 0, answered: 0, fellBack: 0, failed: 0 },
  ...{ p50Ms: null, p95Ms: null, averageMicroInr: null },
};

/** A team's newest tests, with what came of each option. */
export async function listAbTests(db: Database, teamId: string) {
  const tests = await db
    .select()
    .from(abTests)
    .where(eq(abTests.teamId, teamId))
    .orderBy(desc(abTests.startedAt))
    .limit(20);
  if (tests.length === 0) return [];

  const own = sql`(${isAnswered} AND ${traces.model} =
    CASE ${traces.abOption} WHEN 'a' THEN ${abTests.modelA} ELSE ${abTests.modelB} END)`;
  const numbers: SQL = sql`
    SELECT ${traces.abTest} AS test, ${traces.abOption} AS option,
      count(*)::int AS requests,
      count(*) FILTER (WHERE ${own})::int AS answered,
      count(*) FILTER (WHERE ${isAnswered} AND NOT ${own})::int AS "fellBack",
      count(*) FILTER (WHERE ${traces.status} >= 400 AND ${traces.status} <> 499)::int AS failed,
      percentile_disc(0.5) WITHIN GROUP (ORDER BY ${traces.durationMs})
        FILTER (WHERE ${own}) AS "p50Ms",
      percentile_disc(0.95) WITHIN GROUP (ORDER BY ${traces.durationMs})
        FILTER (WHERE ${own}) AS "p95Ms",
      (avg(${traces.costMicroInr}) FILTER (WHERE ${own}))::float8 AS "averageMicroInr"
    FROM ${traces} JOIN ${abTests} ON ${abTests.id} = ${traces.abTest}
    WHERE ${inArray(
      traces.abTest,
      tests.map(({ id }) => id),
    )}
    GROUP BY 1, 2`;
  const rows = (await db.execute(numbers)).rows as (Numbers & { test: string; option: string })[];

  return tests.map((test) => {
    const sumUp = (option: "a" | "b", model: string, percent: number) => {
      const row = rows.find((one) => one.test === test.id && one.option === option);
      return { ...none, ...row, option, model, percent };
    };
    return {
      ...test,
      options: [
        sumUp("a", test.modelA, 100 - test.percentB),
        sumUp("b", test.modelB, test.percentB),
      ],
    };
  });
}
