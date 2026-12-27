import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, test } from "vitest";
import { deleteExpiredAnswers, findAnswer, findSimilarAnswers, saveAnswer } from "./answers.ts";
import { cacheEntries, teams } from "./schema.ts";
import { createTeam, findTeam } from "./teams.ts";
import { createTestDatabase } from "./testing.ts";

let database: Awaited<ReturnType<typeof createTestDatabase>>;

beforeAll(async () => {
  database = await createTestDatabase();
});

afterAll(() => database.drop());

/** Points in a direction, in degrees. The similarity of two is the cosine of the angle between. */
function towards(degrees: number) {
  const angle = (degrees * Math.PI) / 180;
  return [Math.cos(angle), Math.sin(angle), ...Array<number>(382).fill(0)];
}

async function newTeam(settings: { cacheTtlSeconds?: number } = {}) {
  const team = await findTeam(database.db, await createTeam(database.db, settings));
  if (!team) throw new Error("The new team is missing");
  return team.id;
}

const entry = (teamId: string, name: string, vector?: number[]) => ({
  ...{ teamId, context: "c", questionHash: name, question: name, vector },
  ...{ model: "m", answer: { says: name } },
});

const makeOlder = (teamId: string, seconds: number) =>
  database.db
    .update(cacheEntries)
    .set({ createdAt: sql`now() - make_interval(secs => ${seconds})` })
    .where(eq(cacheEntries.teamId, teamId));

test("finds an answer only for the same team, context and question, and until it expires", async () => {
  const teamId = await newTeam();
  const place = { teamId, context: "c", ttlSeconds: 60 };
  await saveAnswer(database.db, entry(teamId, "q"));

  expect(await findAnswer(database.db, place, "q")).toEqual({ model: "m", answer: { says: "q" } });
  expect(await findAnswer(database.db, place, "other")).toBeUndefined();
  expect(await findAnswer(database.db, { ...place, context: "other" }, "q")).toBeUndefined();
  expect(await findAnswer(database.db, { ...place, teamId: await newTeam() }, "q")).toBeUndefined();

  await makeOlder(teamId, 59);
  expect(await findAnswer(database.db, place, "q")).toBeDefined();
  await makeOlder(teamId, 61);
  expect(await findAnswer(database.db, place, "q")).toBeUndefined();
});

test("keeps the numbers of a question in its row, where a search can read them quickly", async () => {
  const { rows } = await database.db.execute(sql`
    SELECT attstorage FROM pg_attribute
    WHERE attrelid = 'cache_entries'::regclass AND attname = 'vector'`);
  expect(rows).toEqual([{ attstorage: "p" }]);
});

test("finds similar questions above the threshold, the closest first", async () => {
  const [teamId, otherTeam] = [await newTeam(), await newTeam()];
  const place = { teamId, context: "c", ttlSeconds: 60 };
  await saveAnswer(database.db, entry(teamId, "far", towards(80)));
  await saveAnswer(database.db, entry(teamId, "near", towards(30)));
  await saveAnswer(database.db, entry(teamId, "nearest", towards(10)));
  await saveAnswer(database.db, entry(teamId, "without a vector"));
  await saveAnswer(database.db, { ...entry(teamId, "elsewhere", towards(0)), context: "other" });
  await saveAnswer(database.db, entry(otherTeam, "another team's", towards(0)));
  const find = async (threshold: number) =>
    (await findSimilarAnswers(database.db, place, towards(0), threshold)).map(
      ({ question }) => question,
    );

  expect(await find(0.7)).toEqual(["nearest", "near"]);
  expect(await find(0.9)).toEqual(["nearest"]);
  expect(await find(1)).toEqual([]);
  await makeOlder(teamId, 61);
  expect(await find(0.7)).toEqual([]);
});

test("a new answer to the same question replaces the old one, and starts its time again", async () => {
  const teamId = await newTeam();
  const place = { teamId, context: "c", ttlSeconds: 60 };
  await saveAnswer(database.db, entry(teamId, "q"));
  await makeOlder(teamId, 61);
  await saveAnswer(database.db, { ...entry(teamId, "q"), answer: { says: "newer" } });

  expect((await findAnswer(database.db, place, "q"))?.answer).toEqual({ says: "newer" });
});

test("deletes what has expired by each team's own time, and nothing else", async () => {
  const [short, long, off] = [
    await newTeam({ cacheTtlSeconds: 60 }),
    await newTeam({ cacheTtlSeconds: 600 }),
    await newTeam({ cacheTtlSeconds: 0 }),
  ];
  for (const teamId of [short, long, off]) {
    await saveAnswer(database.db, entry(teamId, "q"));
    await makeOlder(teamId, 61);
  }
  await deleteExpiredAnswers(database.db);

  const left = await database.db.select({ teamId: cacheEntries.teamId }).from(cacheEntries);
  const ofThese = left.filter(({ teamId }) => [short, long, off].includes(teamId));
  expect(ofThese).toEqual([{ teamId: long }]);
});

test.each([{ cacheThreshold: 1.1 }, { cacheThreshold: -0.1 }, { cacheTtlSeconds: -1 }])(
  "refuses a setting that makes no sense: %j",
  async (settings) => {
    await expect(createTeam(database.db, settings)).rejects.toThrow();
  },
);

test("a new team keeps answers for an hour", async () => {
  await createTeam(database.db, {});
  const [team] = await database.db.select().from(teams).limit(1);

  expect(team).toMatchObject({ cacheThreshold: 0.8, cacheTtlSeconds: 3600 });
});
