import type { Dataset } from "@tomato/shared/dataset";
import { and, count, desc, eq, isNull, max, sql } from "drizzle-orm";
import { type Database, inTransaction } from "./database.ts";
import { apiKeys, datasets, evalResults, evalRuns, teams, traces } from "./schema.ts";

/** Saves the next version of a dataset. */
export function saveDatasetVersion(
  db: Database,
  { teamId, name, content }: { teamId: string; name: string; content: Dataset },
) {
  return inTransaction(db, async (tx) => {
    // One at a time for each team, as with prompts.
    await tx.select({ id: teams.id }).from(teams).where(eq(teams.id, teamId)).for("no key update");
    const [newest] = await tx
      .select({ version: max(datasets.version) })
      .from(datasets)
      .where(isDataset(teamId, name));
    const version = (newest?.version ?? 0) + 1;
    await tx.insert(datasets).values({ teamId, name, version, content });
    return { version };
  });
}

/** One version of a dataset, or the newest. */
export async function findDataset(
  db: Database,
  { teamId, name, version }: { teamId: string; name: string; version?: number },
) {
  const [found] = await db
    .select({ version: datasets.version, content: datasets.content })
    .from(datasets)
    .where(and(isDataset(teamId, name), version ? eq(datasets.version, version) : undefined))
    .orderBy(desc(datasets.version))
    .limit(1);
  return found;
}

/** All datasets of a team, by name, with the number of cases in the newest version. */
export function listDatasets(db: Database, teamId: string) {
  const { name, version, content } = datasets;
  return db
    .selectDistinctOn([name], {
      ...{ name, version },
      cases: sql<number>`jsonb_array_length(${content}->'cases')`,
    })
    .from(datasets)
    .where(eq(datasets.teamId, teamId))
    .orderBy(name, desc(version));
}

const isDataset = (teamId: string, name: string) =>
  and(eq(datasets.teamId, teamId), eq(datasets.name, name));

/** Leaves a run to the eval runner. */
export async function startEvalRun(db: Database, run: typeof evalRuns.$inferInsert) {
  const [started] = await db.insert(evalRuns).values(run).returning({ id: evalRuns.id });
  if (!started) throw new Error("Postgres did not return the new run");
  return started;
}

export async function countOpenRuns(db: Database, teamId: string) {
  const [open] = await db
    .select({ runs: count() })
    .from(evalRuns)
    .where(and(eq(evalRuns.teamId, teamId), isNull(evalRuns.finishedAt)));
  return open?.runs ?? 0;
}

const claimedFor = sql`now() + interval '1 minute'`;

/** The oldest run that waits for a runner. For the next minute it is ours alone. */
export async function claimEvalRun(db: Database) {
  const next = db
    .select({ id: evalRuns.id })
    .from(evalRuns)
    .where(
      and(
        isNull(evalRuns.finishedAt),
        sql`(${evalRuns.claimedUntil} IS NULL OR ${evalRuns.claimedUntil} < now())`,
      ),
    )
    .orderBy(evalRuns.createdAt)
    .limit(1)
    .for("update", { skipLocked: true });
  const [run] = await db
    .update(evalRuns)
    .set({ claimedUntil: claimedFor })
    .where(eq(evalRuns.id, sql`(${next})`))
    .returning();
  return run;
}

export type EvalRun = NonNullable<Awaited<ReturnType<typeof claimEvalRun>>>;

/** Says that we are still working on a run. */
export async function keepEvalRun(db: Database, id: string) {
  await db.update(evalRuns).set({ claimedUntil: claimedFor }).where(eq(evalRuns.id, id));
}

/** Lets go of a run, because it is finished or because somebody else has to go on with it. */
export async function leaveEvalRun(db: Database, id: string, { finished }: { finished: boolean }) {
  await db.delete(apiKeys).where(eq(apiKeys.evalRunId, id));
  await db
    .update(evalRuns)
    .set({ claimedUntil: null, ...(finished && { finishedAt: sql`now()` }) })
    .where(eq(evalRuns.id, id));
}

export async function saveEvalResult(db: Database, result: typeof evalResults.$inferInsert) {
  await db.insert(evalResults).values(result).onConflictDoNothing();
}

/** Every answer of a run so far, with what its request took. */
export function listEvalResults(db: Database, runId: string) {
  const { caseName, promptVersion, model, requestId, passed, output, error } = evalResults;
  const { durationMs, costMicroInr } = traces;
  return db
    .select({
      ...{ caseName, promptVersion, model, requestId, passed, output, error },
      ...{ durationMs, costMicroInr },
    })
    .from(evalResults)
    .leftJoin(traces, eq(traces.id, requestId))
    .where(eq(evalResults.runId, runId))
    .orderBy(caseName, promptVersion, model);
}

export async function findEvalRun(db: Database, teamId: string, id: string) {
  const [run] = await db
    .select()
    .from(evalRuns)
    .where(and(eq(evalRuns.id, id), eq(evalRuns.teamId, teamId)));
  return run;
}

/** A team's newest runs. */
export function listEvalRuns(db: Database, teamId: string) {
  return db
    .select()
    .from(evalRuns)
    .where(eq(evalRuns.teamId, teamId))
    .orderBy(desc(evalRuns.createdAt))
    .limit(50);
}
