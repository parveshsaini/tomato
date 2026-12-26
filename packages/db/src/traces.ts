import { and, count, eq, gte, inArray } from "drizzle-orm";
import type { Database } from "./database.ts";
import { traces } from "./schema.ts";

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
