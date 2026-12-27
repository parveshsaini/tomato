import { createHash, randomBytes } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import type { Database } from "./database.ts";
import { apiKeys, type Policy, routes, teams } from "./schema.ts";

type NewTeam = typeof teams.$inferInsert & Pick<typeof apiKeys.$inferInsert, "requestsPerMinute">;

const newKey = () => `tomato_${randomBytes(32).toString("base64url")}`;

/** Creates a team with one key, and returns the key. It can't be read again later. */
export async function createTeam(
  db: Database,
  { requestsPerMinute, ...team }: NewTeam,
  key = newKey(),
): Promise<string> {
  await db.transaction(async (tx) => {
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

/** All teams but those of outside tests, by name. */
export function listTeams(db: Database) {
  return db
    .select({ id: teams.id, name: teams.name })
    .from(teams)
    .where(eq(teams.isTest, false))
    .orderBy(teams.name);
}

/** A team's policies, by the names of its routes. */
export type Routes = Map<string, Policy>;

/** Finds the team that a key belongs to. In one question to Postgres, because every request asks. */
export async function findTeam(db: Database, key: string) {
  const rows = await db
    .select({
      team: {
        id: teams.id,
        keyId: apiKeys.id,
        requestsPerMinute: apiKeys.requestsPerMinute,
        budgetMicroInr: teams.budgetMicroInr,
        budgetTokens: teams.budgetTokens,
        blockedTopics: teams.blockedTopics,
        cacheThreshold: teams.cacheThreshold,
        cacheTtlSeconds: teams.cacheTtlSeconds,
        isTest: teams.isTest,
      },
      route: routes,
    })
    .from(apiKeys)
    .innerJoin(teams, eq(teams.id, apiKeys.teamId))
    .leftJoin(routes, eq(routes.teamId, apiKeys.teamId))
    .where(eq(apiKeys.keyHash, hashKey(key)));
  const [first] = rows;
  if (!first) return undefined;
  // A team without routes comes back as one row with an empty route.
  const named: Routes = new Map(
    rows.flatMap(({ route }) => (route ? [[route.name, route.policy]] : [])),
  );
  return { ...first.team, routes: named };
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
