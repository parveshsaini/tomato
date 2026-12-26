import { and, cosineDistance, desc, eq, gt, gte, lt, sql } from "drizzle-orm";
import type { Database } from "./database.ts";
import { cacheEntries, teams } from "./schema.ts";

/** Where an answer may be served again. */
type Place = {
  teamId: string;
  context: string;
  /** Older answers are never served, even if they are still here. */
  ttlSeconds: number;
};

/** By Postgres's own clock, which also wrote when an answer was saved. */
const oldest = (ttlSeconds: number) => sql`now() - make_interval(secs => ${ttlSeconds})`;

const isIn = ({ teamId, context, ttlSeconds }: Place) =>
  and(
    eq(cacheEntries.teamId, teamId),
    eq(cacheEntries.context, context),
    gt(cacheEntries.createdAt, oldest(ttlSeconds)),
  );

const { question, model, answer } = cacheEntries;

/** The answer to exactly this question. */
export async function findAnswer(db: Database, place: Place, questionHash: string) {
  const [found] = await db
    .select({ model, answer })
    .from(cacheEntries)
    .where(and(isIn(place), eq(cacheEntries.questionHash, questionHash)));
  return found;
}

/** The answers to the most similar questions, the closest first. */
export function findSimilarAnswers(
  db: Database,
  place: Place,
  vector: number[],
  threshold: number,
) {
  const similarity = sql<number>`1 - (${cosineDistance(cacheEntries.vector, vector)})`;
  return db
    .select({ question, model, answer })
    .from(cacheEntries)
    .where(and(isIn(place), gte(similarity, threshold)))
    .orderBy(desc(similarity))
    .limit(10);
}

/** Saves an answer, in the place of an older one to the same question. */
export async function saveAnswer(db: Database, row: typeof cacheEntries.$inferInsert) {
  const { teamId, context, questionHash } = cacheEntries;
  await db
    .insert(cacheEntries)
    .values(row)
    .onConflictDoUpdate({
      target: [teamId, context, questionHash],
      set: { ...row, createdAt: sql`now()` },
    });
}

/** Deletes every answer that is too old to be served. */
export async function deleteExpiredAnswers(db: Database) {
  await db
    .delete(cacheEntries)
    .where(
      lt(
        cacheEntries.createdAt,
        sql`now() - make_interval(secs => (${db
          .select({ ttl: teams.cacheTtlSeconds })
          .from(teams)
          .where(eq(teams.id, cacheEntries.teamId))}))`,
      ),
    );
}
