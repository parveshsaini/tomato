import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, test } from "vitest";
import {
  findPromptVersion,
  listPrompts,
  promotePrompt,
  readPrompt,
  savePromptVersion,
} from "./prompts.ts";
import { promptPromotions, promptVersions } from "./schema.ts";
import { createTeam, findTeam } from "./teams.ts";
import { createTestDatabase } from "./testing.ts";

let database: Awaited<ReturnType<typeof createTestDatabase>>;

beforeAll(async () => {
  database = await createTestDatabase();
});

afterAll(() => database.drop());

async function newTeam() {
  const team = await findTeam(database.db, await createTeam(database.db, {}));
  if (!team) throw new Error("The new team is missing");
  return team.id;
}

const save = (teamId: string, name: string, text: string) =>
  savePromptVersion(database.db, { teamId, name, text });
const promote = (teamId: string, name: string, version: number) =>
  promotePrompt(database.db, { teamId, name, version, promotedBy: "Asha" });
const find = (teamId: string, name: string, version?: number) =>
  findPromptVersion(database.db, { teamId, name, version });

test("versions count from 1, for each team and each prompt", async () => {
  const [mine, theirs] = [await newTeam(), await newTeam()];

  expect((await save(mine, "chat", "one")).version).toBe(1);
  expect((await save(mine, "chat", "two")).version).toBe(2);
  expect((await save(mine, "mail", "one")).version).toBe(1);
  expect((await save(theirs, "chat", "one")).version).toBe(1);
});

test("versions saved at the same moment all get their own number", async () => {
  const teamId = await newTeam();
  const texts = Array.from({ length: 10 }, (_, i) => `text ${i}`);

  const saved = await Promise.all(texts.map((text) => save(teamId, "chat", text)));

  expect(saved.map(({ version }) => version).sort((a, b) => a - b)).toEqual(
    texts.map((_, i) => i + 1),
  );
  for (const [i, { version }] of saved.entries()) {
    expect((await find(teamId, "chat", version))?.text).toBe(texts[i]);
  }
});

test("the live version is the one promoted last, whatever its number", async () => {
  const [mine, theirs] = [await newTeam(), await newTeam()];
  for (const text of ["one", "two"]) await save(mine, "chat", text);
  await save(theirs, "chat", "theirs");
  await save(mine, "mail", "mail");

  expect(await find(mine, "chat")).toBeUndefined();
  for (const version of [1, 2, 1]) {
    await promote(mine, "chat", version);
    expect((await find(mine, "chat"))?.version).toBe(version);
  }

  expect(await find(mine, "chat")).toEqual({ version: 1, text: "one" });
  expect(await find(mine, "chat", 2)).toEqual({ version: 2, text: "two" });
  expect(await find(mine, "chat", 3)).toBeUndefined();
  expect(await find(mine, "mail")).toBeUndefined();
  expect(await find(theirs, "chat")).toBeUndefined();
});

test("only a version that exists can be promoted", async () => {
  const [mine, theirs] = [await newTeam(), await newTeam()];
  await save(theirs, "chat", "theirs");

  expect(await promote(mine, "chat", 1)).toBeUndefined();
  expect(await promote(theirs, "chat", 2)).toBeUndefined();
  expect(await database.db.$count(promptPromotions, eq(promptPromotions.teamId, mine))).toBe(0);
});

test("Postgres refuses to change a version or the history, whoever asks", async () => {
  const teamId = await newTeam();
  await save(teamId, "chat", "one");
  await promote(teamId, "chat", 1);
  const [versions, promotions] = [
    eq(promptVersions.teamId, teamId),
    eq(promptPromotions.teamId, teamId),
  ];

  for (const change of [
    database.db.update(promptVersions).set({ text: "other" }).where(versions),
    database.db.delete(promptVersions).where(versions),
    database.db.update(promptPromotions).set({ promotedBy: "nobody" }).where(promotions),
    database.db.delete(promptPromotions).where(promotions),
  ]) {
    await expect(change).rejects.toMatchObject({
      cause: { message: expect.stringContaining("are never changed") },
    });
  }
  expect(await find(teamId, "chat")).toEqual({ version: 1, text: "one" });
});

test("shows a team its own prompts, with every version and promotion, the newest first", async () => {
  const [mine, theirs] = [await newTeam(), await newTeam()];
  for (const text of ["one", "two"]) await save(mine, "chat", text);
  await save(mine, "a-draft", "draft");
  await save(theirs, "chat", "theirs");
  await promote(mine, "chat", 2);
  await promote(mine, "chat", 1);

  expect(await listPrompts(database.db, mine)).toEqual([
    { name: "a-draft", live: null, newest: 1 },
    { name: "chat", live: 1, newest: 2 },
  ]);
  const { versions, promotions } = await readPrompt(database.db, mine, "chat");
  expect(versions).toEqual([
    { version: 2, text: "two", createdAt: expect.any(Date) },
    { version: 1, text: "one", createdAt: expect.any(Date) },
  ]);
  expect(promotions).toEqual([
    { version: 1, promotedBy: "Asha", promotedAt: expect.any(Date) },
    { version: 2, promotedBy: "Asha", promotedAt: expect.any(Date) },
  ]);
  expect(await readPrompt(database.db, theirs, "a-draft")).toEqual({
    versions: [],
    promotions: [],
  });
});
