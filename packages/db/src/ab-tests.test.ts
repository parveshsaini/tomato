import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, test } from "vitest";
import { endAbTest, listAbTests, startAbTest } from "./ab-tests.ts";
import { createTeam, findTeam, findTeamById, saveRoute } from "./teams.ts";
import { createTestDatabase } from "./testing.ts";
import { saveTraces } from "./traces.ts";

let database: Awaited<ReturnType<typeof createTestDatabase>>;

beforeAll(async () => {
  database = await createTestDatabase();
});
afterAll(() => database.drop());

const models = { modelA: "small", modelB: "large", percentB: 20 };

async function setUp() {
  const { db } = database;
  const key = await createTeam(db, {});
  const read = async () => {
    const team = await findTeam(db, key);
    if (!team) throw new Error("The team is gone");
    return team;
  };
  const { id: teamId } = await read();
  const start = (route = "default") => startAbTest(db, { teamId, route, ...models });
  return { db, teamId, read, start };
}

type Trace = Partial<Parameters<typeof saveTraces>[1][number]>;

/** Requests that took part in a test. */
const took = (abTest: string, traces: Trace[]) =>
  saveTraces(
    database.db,
    traces.map((trace) => ({
      ...{ id: randomUUID(), startedAt: new Date(), stream: false, status: 200, durationMs: 100 },
      ...{ cache: "skip" as const, abTest },
      ...trace,
    })),
  );

test("counts from the next look at the team, and only until it ends", async () => {
  const { db, teamId, read, start } = await setUp();
  expect((await read()).abTests.size).toBe(0);
  const { id = "" } = (await start()) ?? {};

  const { abTests, routes } = await read();
  expect(abTests.get("default")).toMatchObject({ id, ...models });
  expect(routes).toEqual(new Map([["default", "cheapest"]]));
  expect((await findTeamById(db, teamId))?.abTests.get("default")?.id).toBe(id);

  expect(await endAbTest(db, { teamId, id })).toBe(true);
  expect((await read()).abTests.size).toBe(0);
  expect((await listAbTests(db, teamId))[0]?.endedAt).toBeInstanceOf(Date);
});

test("leaves the policy of a route as it was", async () => {
  const { db, teamId, read, start } = await setUp();
  await saveRoute(db, { teamId, name: "default", policy: "fastest" });
  await saveRoute(db, { teamId, name: "support", policy: "best-quality" });
  await start();

  const { abTests, routes } = await read();
  expect(Object.fromEntries(routes)).toEqual({ default: "fastest", support: "best-quality" });
  expect([...abTests.keys()]).toEqual(["default"]);
});

test("a route has one test at a time, also when two people start one", async () => {
  const { db, teamId, start } = await setUp();
  await saveRoute(db, { teamId, name: "support", policy: "cheapest" });
  const started = (await Promise.all([start(), start(), start()])).filter(Boolean);

  expect(started).toHaveLength(1);
  expect(await start("support")).toBeDefined();
  await endAbTest(db, { teamId, id: started[0]?.id ?? "" });
  expect(await start()).toBeDefined();
});

test("another team can't end it, and nobody can end it twice", async () => {
  const { db, teamId, start } = await setUp();
  const { teamId: other } = await setUp();
  const { id = "" } = (await start()) ?? {};

  expect(await endAbTest(db, { teamId: other, id })).toBe(false);
  expect(await endAbTest(db, { teamId, id })).toBe(true);
  expect(await endAbTest(db, { teamId, id })).toBe(false);
  expect(await listAbTests(db, other)).toEqual([]);
});

test("each option is measured by the answers of its own model", async () => {
  const { db, teamId, start } = await setUp();
  const { id = "" } = (await start()) ?? {};
  const a = { abOption: "a" as const, model: "small", costMicroInr: 10 };
  const b = { abOption: "b" as const, model: "large", costMicroInr: 40 };
  await took(id, [
    ...[100, 200, 300].map((durationMs) => ({ ...a, durationMs })),
    // Slow and expensive, but not because of model A.
    { ...a, model: "large", durationMs: 9000, costMicroInr: 5000 },
    { ...a, status: 503, durationMs: 8000 },
    // Left before the answer. That is no failure, and no answer.
    { ...a, status: 499, durationMs: 7000 },
    { ...b, durationMs: 700, costMicroInr: 41 },
    { ...b, durationMs: 800 },
  ]);

  const [found] = await listAbTests(db, teamId);
  expect(found?.options).toMatchObject([
    {
      ...{ option: "a", model: "small", percent: 80 },
      ...{ requests: 6, answered: 3, fellBack: 1, failed: 1 },
      ...{ p50Ms: 200, p95Ms: 300, averageMicroInr: 10 },
    },
    {
      ...{ option: "b", model: "large", percent: 20 },
      ...{ requests: 2, answered: 2, fellBack: 0, failed: 0 },
      ...{ p50Ms: 700, p95Ms: 800, averageMicroInr: 40.5 },
    },
  ]);
});

test("the newest comes first, and each has its own numbers", async () => {
  const { db, teamId, start } = await setUp();
  const { id: old = "" } = (await start()) ?? {};
  await took(old, [{ abOption: "b", model: "large" }]);
  await endAbTest(db, { teamId, id: old });
  const { id: recent = "" } = (await start()) ?? {};

  const found = await listAbTests(db, teamId);
  expect(found.map(({ id }) => id)).toEqual([recent, old]);
  expect(found.map(({ options }) => options.map(({ requests }) => requests))).toEqual([
    [0, 0],
    [0, 1],
  ]);
  expect(found[0]?.options[0]).toMatchObject({ p50Ms: null, averageMicroInr: null });
});
