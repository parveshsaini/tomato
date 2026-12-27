import { createHash, randomBytes } from "node:crypto";
import { and, eq, isNull, sql } from "drizzle-orm";
import { type Database, inTransaction } from "./database.ts";
import { abTests, apiKeys, type Policy, routes, teams, usageLedger } from "./schema.ts";

type NewTeam = typeof teams.$inferInsert & Pick<typeof apiKeys.$inferInsert, "requestsPerMinute">;

const newKey = () => `tomato_${randomBytes(32).toString("base64url")}`;

/** Creates a team with one key, and returns the key. It can't be read again later. */
export async function createTeam(
  db: Database,
  { requestsPerMinute, ...team }: NewTeam,
  key = newKey(),
): Promise<string> {
  await inTransaction(db, async (tx) => {
    const [created] = await tx.insert(teams).values(team).returning({ id: teams.id });
    if (!created) throw new Error("Postgres did not return the new team");
    await tx
      .insert(apiKeys)
      .values({ teamId: created.id, keyHash: hashKey(key), requestsPerMinute });
  });
  return key;
}

/** Gives a team one more key, and returns it. */
export async function createKey(db: Database, row: Omit<typeof apiKeys.$inferInsert, "keyHash">) {
  const key = newKey();
  await db.insert(apiKeys).values({ ...row, keyHash: hashKey(key) });
  return key;
}

/** Creates a team for a key that we were given, unless it has one already. */
export async function ensureTeam(db: Database, key: string, team: NewTeam) {
  const found = await findTeam(db, key);
  if (!found) return void (await createTeam(db, team, key));
  // It may be from a time when teams had no names.
  const { name } = team;
  const nameless = and(eq(teams.id, found.id), isNull(teams.name));
  if (name) await db.update(teams).set({ name }).where(nameless);
}

/** All teams but those of outside tests, by name, with what they spent since a moment. */
export function listTeams(db: Database, since: Date) {
  const { id, name, budgetMicroInr, budgetTokens } = teams;
  return db
    .select({
      ...{ id, name, budgetMicroInr, budgetTokens },
      spentMicroInr: sql<number>`(SELECT coalesce(sum(${usageLedger.costMicroInr}), 0)::float8
        FROM ${usageLedger} WHERE ${usageLedger.teamId} = ${id}
        AND ${usageLedger.startedAt} >= ${since.toISOString()})`,
    })
    .from(teams)
    .where(eq(teams.isTest, false))
    .orderBy(name);
}

/** Changes what is given, and leaves the rest. */
export async function changeTeam(db: Database, id: string, change: Partial<NewTeam>) {
  await db.update(teams).set(change).where(eq(teams.id, id));
}

/** A team's keys, the oldest first. Without those that the eval runner made for a run. */
export function listKeys(db: Database, teamId: string) {
  const { id, name, requestsPerMinute, createdAt } = apiKeys;
  return db
    .select({ id, name, requestsPerMinute, createdAt })
    .from(apiKeys)
    .where(isKeyOf(teamId))
    .orderBy(createdAt);
}

/** Changes how often a key may be used. False if the team has no such key. */
export async function changeKey(
  db: Database,
  {
    teamId,
    id,
    requestsPerMinute,
  }: { teamId: string; id: string; requestsPerMinute: number | null },
) {
  const changed = await db.update(apiKeys).set({ requestsPerMinute }).where(isKeyOf(teamId, id));
  return changed.rowCount === 1;
}

/** Takes a key back. The next request with it is refused. False if the team has no such key. */
export async function deleteKey(db: Database, { teamId, id }: { teamId: string; id: string }) {
  const deleted = await db.delete(apiKeys).where(isKeyOf(teamId, id));
  return deleted.rowCount === 1;
}

const isKeyOf = (teamId: string, id?: string) =>
  and(eq(apiKeys.teamId, teamId), isNull(apiKeys.evalRunId), id ? eq(apiKeys.id, id) : undefined);

/** A team's policies, by the names of its routes. */
export type Routes = Map<string, Policy>;

type AbTest = Pick<typeof abTests.$inferSelect, "id" | "modelA" | "modelB" | "percentB">;

/** The tests that are running, by the names of their routes. */
export type AbTests = Map<string, AbTest>;

const settings = {
  id: teams.id,
  budgetMicroInr: teams.budgetMicroInr,
  budgetTokens: teams.budgetTokens,
  blockedTopics: teams.blockedTopics,
  cacheThreshold: teams.cacheThreshold,
  cacheTtlSeconds: teams.cacheTtlSeconds,
  isTest: teams.isTest,
};

/** Finds the team that a key belongs to. In one question to Postgres, because every request asks. */
export async function findTeam(db: Database, key: string) {
  const rows = await db
    .select({
      team: { ...settings, keyId: apiKeys.id, requestsPerMinute: apiKeys.requestsPerMinute },
      route: routes,
      abTest: abTests,
    })
    .from(apiKeys)
    .innerJoin(teams, eq(teams.id, apiKeys.teamId))
    .leftJoin(routes, eq(routes.teamId, apiKeys.teamId))
    .leftJoin(abTests, isRunningOnRoute)
    .where(eq(apiKeys.keyHash, hashKey(key)));
  return withRoutes(rows);
}

/** Finds a team by its ID, for people who may see every team. */
export async function findTeamById(db: Database, id: string) {
  const rows = await db
    .select({ team: { ...settings, name: teams.name }, route: routes, abTest: abTests })
    .from(teams)
    .leftJoin(routes, eq(routes.teamId, teams.id))
    .leftJoin(abTests, isRunningOnRoute)
    .where(eq(teams.id, id));
  return withRoutes(rows);
}

const isRunningOnRoute = and(
  eq(abTests.teamId, routes.teamId),
  eq(abTests.route, routes.name),
  isNull(abTests.endedAt),
);

type Row<T> = {
  team: T;
  route: typeof routes.$inferSelect | null;
  abTest: typeof abTests.$inferSelect | null;
};

function withRoutes<T>(rows: Row<T>[]) {
  const [first] = rows;
  if (!first) return undefined;
  // A team without routes comes back as one row with an empty route.
  const named: Routes = new Map(
    rows.flatMap(({ route }) => (route ? [[route.name, route.policy]] : [])),
  );
  const running: AbTests = new Map(
    rows.flatMap(({ abTest }) => (abTest ? [[abTest.route, abTest]] : [])),
  );
  return { ...first.team, routes: named, abTests: running };
}

/** A team, and what the key that was used may do. */
export type Team = NonNullable<Awaited<ReturnType<typeof findTeam>>>;

/** Creates a route, or changes the policy of the one with this name. */
export async function saveRoute(db: Database, route: typeof routes.$inferInsert) {
  await db
    .insert(routes)
    .values(route)
    .onConflictDoUpdate({ target: [routes.teamId, routes.name], set: { policy: route.policy } });
}

/**
 * A plain hash is enough, because a key is 32 random bytes that nobody can guess. The slow
 * hashes made for passwords would add their delay to every request.
 */
export function hashKey(key: string) {
  return createHash("sha256").update(key).digest("hex");
}
