import { and, eq, gte, lt, type SQL, sql } from "drizzle-orm";
import type { Database } from "./database.ts";
import { teams, traces, usageLedger } from "./schema.ts";

/** Which requests to look at. */
export type Filter = {
  from: Date;
  /** The first moment that no longer counts. */
  to: Date;
  /** One team, or `test` for all those that outside tests made. */
  team?: string;
};

export const matches = (
  table: typeof traces | typeof usageLedger,
  { from, to, team }: Filter,
): SQL | undefined =>
  and(
    gte(table.startedAt, from),
    lt(table.startedAt, to),
    team === "test"
      ? sql`${table.teamId} IN (SELECT id FROM teams WHERE is_test)`
      : team
        ? eq(table.teamId, team)
        : undefined,
  );

/** A model wrote an answer. What came from the cache would make our models look fast. */
export const isAnswered = sql`(${traces.status} < 400 AND ${traces.cache} IS DISTINCT FROM 'exact'
  AND ${traces.cache} IS DISTINCT FROM 'similar')`;

/** Somebody else answered after a provider had failed. */
export const isRescued = sql`(${traces.status} < 400
  AND ${traces.attempts} @? '$[*] ? (exists (@.error) && !exists (@.purpose))')`;

/** Percentiles come from the requests themselves. The average of two of them means nothing. */
const numbers = sql`
  count(*)::int AS requests,
  count(*) FILTER (WHERE ${isAnswered})::int AS answered,
  count(*) FILTER (WHERE ${traces.status} >= 500)::int AS failed,
  count(*) FILTER (WHERE ${traces.status} BETWEEN 400 AND 499)::int AS refused,
  count(*) FILTER (WHERE ${isRescued})::int AS rescued,
  count(*) FILTER (WHERE ${traces.cache} IN ('exact', 'similar'))::int AS "cacheHits",
  count(*) FILTER (WHERE ${traces.cache} = 'miss')::int AS "cacheMisses",
  percentile_disc(0.5) WITHIN GROUP (ORDER BY ${traces.durationMs})
    FILTER (WHERE ${isAnswered}) AS "p50Ms",
  percentile_disc(0.95) WITHIN GROUP (ORDER BY ${traces.durationMs})
    FILTER (WHERE ${isAnswered}) AS "p95Ms",
  percentile_disc(0.5) WITHIN GROUP (ORDER BY ${traces.firstTokenMs})
    FILTER (WHERE ${isAnswered}) AS "firstTokenP50Ms",
  percentile_disc(0.95) WITHIN GROUP (ORDER BY ${traces.firstTokenMs})
    FILTER (WHERE ${isAnswered}) AS "firstTokenP95Ms"`;

export type Numbers = {
  requests: number;
  answered: number;
  failed: number;
  refused: number;
  rescued: number;
  cacheHits: number;
  cacheMisses: number;
  p50Ms: number | null;
  p95Ms: number | null;
  firstTokenP50Ms: number | null;
  firstTokenP95Ms: number | null;
};

/** From the ledger, because traces can get lost and money can't. */
const spend = sql`
  coalesce(sum(${usageLedger.costMicroInr}), 0)::float8 AS "microInr",
  coalesce(sum(${usageLedger.inputTokens} + ${usageLedger.outputTokens}), 0)::float8 AS tokens`;

type Spend = { microInr: number; tokens: number };

export type Stats = Awaited<ReturnType<typeof readStats>>;

/** All that the dashboard shows for a time. `stepMinutes` is the length of a piece of its charts. */
export async function readStats(db: Database, filter: Filter, stepMinutes: number) {
  const read = async <T>(query: SQL) => (await db.execute(query)).rows as T[];
  const wanted = matches(traces, filter);
  const paid = matches(usageLedger, filter);
  // Counted from the start, so that a piece of a day begins with the day in India.
  const step = (table: typeof traces | typeof usageLedger) =>
    sql`(extract(epoch FROM date_bin(make_interval(mins => ${stepMinutes}), ${table.startedAt},
      ${filter.from.toISOString()}::timestamptz)) * 1000)::float8`;

  const [totals, spent, steps, spentSteps, byTeam, spentByTeam, models, spentByModel, reasons] =
    await Promise.all([
      read<Numbers>(sql`SELECT ${numbers} FROM ${traces} WHERE ${wanted}`),
      read<Spend>(sql`SELECT ${spend} FROM ${usageLedger} WHERE ${paid}`),
      read<Numbers & { at: number }>(
        sql`SELECT ${step(traces)} AS at, ${numbers} FROM ${traces} WHERE ${wanted} GROUP BY 1`,
      ),
      read<Spend & { at: number }>(
        sql`SELECT ${step(usageLedger)} AS at, ${spend} FROM ${usageLedger} WHERE ${paid}
            GROUP BY 1`,
      ),
      read<Numbers & { id: string | null }>(
        sql`SELECT ${traces.teamId} AS id, ${numbers} FROM ${traces} WHERE ${wanted} GROUP BY 1`,
      ),
      read<Spend & { id: string }>(
        sql`SELECT ${usageLedger.teamId} AS id, ${spend} FROM ${usageLedger} WHERE ${paid}
            GROUP BY 1`,
      ),
      // A skipped provider wasn't asked, so it neither answered nor failed.
      read<Attempts>(
        sql`SELECT a->>'provider' AS provider, a->>'model' AS model, count(*)::int AS attempts,
              count(*) FILTER (WHERE a ? 'error')::int AS failed,
              percentile_disc(0.5) WITHIN GROUP (ORDER BY (a->>'durationMs')::int)
                FILTER (WHERE NOT a ? 'error') AS "p50Ms",
              percentile_disc(0.95) WITHIN GROUP (ORDER BY (a->>'durationMs')::int)
                FILTER (WHERE NOT a ? 'error') AS "p95Ms"
            FROM ${traces}, jsonb_array_elements(${traces.attempts}) AS a
            WHERE ${wanted} AND a->>'error' IS DISTINCT FROM 'its circuit breaker is open'
            GROUP BY 1, 2 ORDER BY 3 DESC, 2`,
      ),
      read<Spend & { model: string }>(
        sql`SELECT ${usageLedger.model} AS model, ${spend} FROM ${usageLedger} WHERE ${paid}
            GROUP BY 1`,
      ),
      read<{ status: number; error: string | null; requests: number }>(
        sql`SELECT ${traces.status} AS status, ${traces.error} AS error, count(*)::int AS requests
            FROM ${traces} WHERE ${wanted} AND ${traces.status} >= 400
            GROUP BY 1, 2 ORDER BY 3 DESC, 1, 2 LIMIT 10`,
      ),
    ]);

  const nothing: Spend = { microInr: 0, tokens: 0 };
  const names = await db
    .select({ id: teams.id, name: teams.name, isTest: teams.isTest, budget: teams.budgetMicroInr })
    .from(teams)
    .where(
      sql`${teams.id} IN (SELECT ${traces.teamId} FROM ${traces} WHERE ${wanted}
        UNION SELECT ${usageLedger.teamId} FROM ${usageLedger} WHERE ${paid})`,
    );
  const all = [...names, { id: null, name: null, isTest: false, budget: null }];
  return {
    totals: { ...(totals[0] ?? noNumbers), ...(spent[0] ?? nothing) },
    /** Every piece of the time, also when nothing happened in it. */
    steps: stepsBetween(filter, stepMinutes).map((at) => ({
      ...(steps.find((one) => one.at === at) ?? noNumbers),
      ...(spentSteps.find((one) => one.at === at) ?? nothing),
      at: new Date(at),
    })),
    /** Who spent the most comes first. Without an ID, it is the requests with a wrong key. */
    teams: all
      .map((team) => ({
        ...(byTeam.find(({ id }) => id === team.id) ?? noNumbers),
        ...(spentByTeam.find(({ id }) => id === team.id) ?? nothing),
        ...team,
      }))
      .filter(({ requests, microInr }) => requests > 0 || microInr > 0)
      .sort((a, b) => b.microInr - a.microInr || b.requests - a.requests),
    models: models.map((one) => ({
      ...one,
      ...(spentByModel.find(({ model }) => model === one.model) ?? nothing),
    })),
    reasons,
  };
}

type Attempts = {
  provider: string;
  model: string;
  attempts: number;
  failed: number;
  p50Ms: number | null;
  p95Ms: number | null;
};

const noNumbers: Numbers = {
  ...{ requests: 0, answered: 0, failed: 0, refused: 0, rescued: 0, cacheHits: 0, cacheMisses: 0 },
  ...{ p50Ms: null, p95Ms: null, firstTokenP50Ms: null, firstTokenP95Ms: null },
};

function stepsBetween({ from, to }: Filter, minutes: number) {
  const length = minutes * 60_000;
  const count = Math.ceil((to.getTime() - from.getTime()) / length);
  return Array.from({ length: count }, (_, place) => from.getTime() + place * length);
}
