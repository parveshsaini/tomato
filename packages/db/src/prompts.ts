import { and, desc, eq, max, sql } from "drizzle-orm";
import { type Database, inTransaction } from "./database.ts";
import { promptPromotions, promptVersions, teams } from "./schema.ts";

/** Saves a text as the next version of a prompt. It isn't live until someone promotes it. */
export function savePromptVersion(
  db: Database,
  { teamId, name, text }: { teamId: string; name: string; text: string },
) {
  return inTransaction(db, async (tx) => {
    // One at a time for each team, or two of them would get the same number.
    await tx.select({ id: teams.id }).from(teams).where(eq(teams.id, teamId)).for("no key update");
    const [newest] = await tx
      .select({ version: max(promptVersions.version) })
      .from(promptVersions)
      .where(isVersionOf(teamId, name));
    const version = (newest?.version ?? 0) + 1;
    await tx.insert(promptVersions).values({ teamId, name, version, text });
    return { version };
  });
}

/** Makes a version live, a new one or an old one. Undefined if it doesn't exist. */
export async function promotePrompt(
  db: Database,
  promotion: { teamId: string; name: string; version: number; promotedBy: string },
) {
  if (!(await findPromptVersion(db, promotion))) return undefined;
  const [added] = await db
    .insert(promptPromotions)
    .values(promotion)
    .returning({ promotedAt: promptPromotions.promotedAt });
  return added;
}

/** Finds one version of a prompt, or the live one. In one question, because requests wait for it. */
export async function findPromptVersion(
  db: Database,
  { teamId, name, version }: { teamId: string; name: string; version?: number },
) {
  const [found] = await db
    .select({ version: promptVersions.version, text: promptVersions.text })
    .from(promptVersions)
    .where(
      and(
        isVersionOf(teamId, name),
        eq(promptVersions.version, version ?? liveVersion(db, teamId, name)),
      ),
    );
  return found;
}

/** All prompts of a team, with the numbers of the live and the newest version. */
export function listPrompts(db: Database, teamId: string) {
  const { name, version } = promptVersions;
  return db
    .select({
      name,
      live: sql<number | null>`${liveVersion(db, teamId, name)}`,
      newest: sql<number>`${max(version)}`,
    })
    .from(promptVersions)
    .where(eq(promptVersions.teamId, teamId))
    .groupBy(name)
    .orderBy(name);
}

/** The versions of a prompt and who made them live, the newest hundred of each. */
export async function readPrompt(db: Database, teamId: string, name: string) {
  const { version, text, createdAt } = promptVersions;
  const { version: promoted, promotedBy, promotedAt, id } = promptPromotions;
  const [versions, promotions] = await Promise.all([
    db
      .select({ version, text, createdAt })
      .from(promptVersions)
      .where(isVersionOf(teamId, name))
      .orderBy(desc(version))
      .limit(100),
    db
      .select({ version: promoted, promotedBy, promotedAt })
      .from(promptPromotions)
      .where(and(eq(promptPromotions.teamId, teamId), eq(promptPromotions.name, name)))
      .orderBy(desc(id))
      .limit(100),
  ]);
  return { versions, promotions };
}

const isVersionOf = (teamId: string, name: string) =>
  and(eq(promptVersions.teamId, teamId), eq(promptVersions.name, name));

/** The newest promotion counts, so going back to an old version is a promotion like any other. */
const liveVersion = (db: Database, teamId: string, name: string | typeof promptVersions.name) =>
  db
    .select({ version: promptPromotions.version })
    .from(promptPromotions)
    .where(and(eq(promptPromotions.teamId, teamId), eq(promptPromotions.name, name)))
    .orderBy(desc(promptPromotions.id))
    .limit(1);
