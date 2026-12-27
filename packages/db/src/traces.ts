import { and, count, desc, eq, gte, inArray, lt, sql } from "drizzle-orm";
import type { Database } from "./database.ts";
import { teams, traces } from "./schema.ts";
import { type Filter, isAnswered, isRescued, matches } from "./stats.ts";

/** Saves traces, except the ones we already have. */
export async function saveTraces(db: Database, rows: (typeof traces.$inferInsert)[]) {
  if (rows.length > 0) await db.insert(traces).values(rows).onConflictDoNothing();
}

/** Finds one of a team's own requests. */
export async function findTrace(db: Database, teamId: string, id: string) {
  const [trace] = await db
    .select()
    .from(traces)
    .where(and(eq(traces.id, id), eq(traces.teamId, teamId)));
  return trace;
}

/** A team's requests of one session, oldest first. The newest hundred, if there are more. */
export async function listSession(db: Database, teamId: string, session: string) {
  const newest = await db
    .select()
    .from(traces)
    .where(and(eq(traces.session, session), eq(traces.teamId, teamId)))
    .orderBy(desc(traces.startedAt))
    .limit(100);
  return newest.reverse();
}

/** How often a team's questions were answered from the cache, out of the times that we looked. */
export async function countCacheResults(db: Database, teamId: string, since: Date) {
  const rows = await db
    .select({ cache: traces.cache, times: count() })
    .from(traces)
    .where(
      and(
        eq(traces.teamId, teamId),
        gte(traces.startedAt, since),
        inArray(traces.cache, ["exact", "similar", "miss"]),
      ),
    )
    .groupBy(traces.cache);
  const misses = rows.find(({ cache }) => cache === "miss")?.times ?? 0;
  const all = rows.reduce((sum, { times }) => sum + times, 0);
  return { hits: all - misses, misses };
}

/** The kinds of requests that people look for. */
export const outcomes = ["answered", "failed", "refused", "saved", "rescued"] as const;

export type Outcome = (typeof outcomes)[number];

const isOutcome = {
  answered: isAnswered,
  failed: sql`${traces.status} >= 500`,
  refused: sql`${traces.status} BETWEEN 400 AND 499`,
  saved: inArray(traces.cache, ["exact", "similar"]),
  rescued: isRescued,
};

const withTeam = { trace: traces, team: { name: teams.name, isTest: teams.isTest } };

/** Requests of any team, the newest first. */
export function listTraces(
  db: Database,
  { outcome, session, ...filter }: Filter & { outcome?: Outcome; session?: string },
  limit: number,
) {
  return db
    .select(withTeam)
    .from(traces)
    .leftJoin(teams, eq(teams.id, traces.teamId))
    .where(
      and(
        matches(traces, filter),
        outcome && isOutcome[outcome],
        session ? eq(traces.session, session) : undefined,
      ),
    )
    .orderBy(desc(traces.startedAt))
    .limit(limit);
}

/** Finds a request of any team. */
export async function findAnyTrace(db: Database, id: string) {
  const [found] = await db
    .select(withTeam)
    .from(traces)
    .leftJoin(teams, eq(teams.id, traces.teamId))
    .where(eq(traces.id, id));
  return found;
}

/** Deletes what is older than so many days. What was spent stays in the ledger. */
export async function deleteOldTraces(db: Database, days: number) {
  await db.delete(traces).where(lt(traces.startedAt, sql`now() - make_interval(days => ${days})`));
}
