import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, test } from "vitest";
import { saveSpend } from "./ledger.ts";
import { readStats } from "./stats.ts";
import { createTeam, ensureTeam, findTeam, listTeams } from "./teams.ts";
import { createTestDatabase } from "./testing.ts";
import { deleteOldTraces, findAnyTrace, listTraces, saveTraces } from "./traces.ts";

let database: Awaited<ReturnType<typeof createTestDatabase>>;

beforeAll(async () => {
  database = await createTestDatabase();
});
afterAll(() => database.drop());

type Trace = Partial<Parameters<typeof saveTraces>[1][number]>;

let hours = 0;

/** A few hours that no other test uses, and functions that save what happened in them. */
function aTimeOfItsOwn() {
  const { db } = database;
  hours += 100;
  const from = new Date(Date.UTC(2026, 0, 1, hours, 30));
  const after = (minutes: number) => new Date(from.getTime() + minutes * 60_000);
  return {
    ...{ from, after, all: { from, to: after(180) } },
    async asked(minutes: number, trace: Trace = {}) {
      const id = randomUUID();
      await saveTraces(db, [
        { id, startedAt: after(minutes), stream: false, status: 200, durationMs: 100, ...trace },
      ]);
      return id;
    },
    async paid(minutes: number, teamId: string, costMicroInr: number, model = "small") {
      await saveSpend(db, [
        {
          ...{ requestId: randomUUID(), attempt: 1, teamId, startedAt: after(minutes) },
          ...{ provider: "openai", model, inputTokens: 70, cachedTokens: 0, cacheWriteTokens: 0 },
          ...{ outputTokens: 30, estimated: false, usdToInr: 90, costMicroInr },
        },
      ]);
    },
  };
}

async function aTeam(team: Parameters<typeof createTeam>[1] = {}) {
  const found = await findTeam(database.db, await createTeam(database.db, team));
  return found?.id ?? "";
}

const answered = (durationMs: number): Trace => ({ durationMs, cache: "miss" });
const attempt = { provider: "openai", model: "small", reason: "cheapest" as const, durationMs: 50 };

test("counts every request once, by what came of it", async () => {
  const { all, asked } = aTimeOfItsOwn();
  await asked(1, answered(100));
  await asked(1, { cache: null });
  await asked(1, { cache: "skip" });
  await asked(1, { cache: "exact" });
  await asked(1, { cache: "similar" });
  for (const status of [400, 429, 499]) await asked(1, { status });
  for (const status of [500, 502]) await asked(1, { status, cache: "miss" });

  const { totals } = await readStats(database.db, all, 60);
  expect(totals).toMatchObject({
    ...{ requests: 10, answered: 3, refused: 3, failed: 2 },
    ...{ cacheHits: 2, cacheMisses: 3 },
  });
});

test("percentiles are real answers, and only of a model", async () => {
  const { all, asked } = aTimeOfItsOwn();
  for (let one = 1; one <= 20; one++) await asked(1, answered(one * 100));
  // Neither the fast saved answers nor a slow failure change them.
  for (let one = 0; one < 30; one++) await asked(1, { cache: "exact", durationMs: 1 });
  await asked(1, { status: 502, durationMs: 60_000 });

  const { totals } = await readStats(database.db, all, 60);
  expect(totals).toMatchObject({ p50Ms: 1000, p95Ms: 1900 });
});

test("percentiles of the whole time aren't the average of its pieces", async () => {
  const { all, asked } = aTimeOfItsOwn();
  for (const ms of [100, 100, 100, 100]) await asked(10, answered(ms));
  await asked(70, answered(900));

  const { totals, steps } = await readStats(database.db, all, 60);
  expect(steps.map(({ p50Ms }) => p50Ms)).toEqual([100, 900, null]);
  expect(totals.p50Ms).toBe(100);
});

test("shows every piece of the time, also an empty one", async () => {
  const { all, from, after, asked, paid } = aTimeOfItsOwn();
  const team = await aTeam();
  await asked(0);
  await asked(59);
  await asked(120);
  await paid(121, team, 500);

  const { steps } = await readStats(database.db, all, 60);
  expect(steps.map(({ at, requests, microInr }) => ({ at, requests, microInr }))).toEqual([
    { at: from, requests: 2, microInr: 0 },
    { at: after(60), requests: 0, microInr: 0 },
    { at: after(120), requests: 1, microInr: 500 },
  ]);
});

test("leaves out what came before and what comes after", async () => {
  const { all, asked, paid } = aTimeOfItsOwn();
  const team = await aTeam();
  for (const minute of [-1, 0, 179, 180]) {
    await asked(minute, { teamId: team });
    await paid(minute, team, 10);
  }
  const { totals } = await readStats(database.db, all, 60);
  expect(totals).toMatchObject({ requests: 2, microInr: 20, tokens: 200 });
});

test("adds up the spend from the ledger, also when a trace got lost", async () => {
  const { all, asked, paid } = aTimeOfItsOwn();
  const [small, big] = [await aTeam({ name: "a", budgetMicroInr: 5 }), await aTeam({ name: "b" })];
  await asked(1, { teamId: small, costMicroInr: 999 });
  await asked(1, { teamId: small });
  await paid(1, small, 100);
  await paid(1, big, 300, "large");
  await asked(1, { teamId: null, status: 401 });

  const { totals, teams } = await readStats(database.db, all, 60);
  expect(totals.microInr).toBe(400);
  expect(teams).toMatchObject([
    { id: big, name: "b", requests: 0, microInr: 300, budget: null },
    { id: small, name: "a", requests: 2, microInr: 100, budget: 5 },
    { id: null, name: null, requests: 1, microInr: 0 },
  ]);
});

test("looks at one team, or at all that tests made", async () => {
  const { all, asked, paid } = aTimeOfItsOwn();
  const [real, ...tests] = [
    await aTeam({ name: "real" }),
    await aTeam({ isTest: true }),
    await aTeam({ isTest: true }),
  ];
  for (const teamId of [real, ...tests]) {
    await asked(1, { teamId, attempts: [attempt] });
    await paid(1, teamId, 10);
  }
  const requestsOf = async (team?: string) => {
    const { totals, teams, models } = await readStats(database.db, { ...all, team }, 60);
    const everywhere = [totals.requests, totals.microInr / 10, teams.length, models[0]?.attempts];
    return new Set(everywhere);
  };
  expect(await requestsOf()).toEqual(new Set([3]));
  expect(await requestsOf(real)).toEqual(new Set([1]));
  expect(await requestsOf("test")).toEqual(new Set([2]));
});

test("a provider that was skipped was neither asked, nor did it fail", async () => {
  const { all, asked, paid } = aTimeOfItsOwn();
  const failed = { ...attempt, error: "openai answered with 503", durationMs: 9 };
  const skipped = { ...attempt, error: "its circuit breaker is open", durationMs: 0 };
  const claude = { ...attempt, provider: "claude", model: "other", durationMs: 70 };
  await asked(1, { attempts: [failed, claude] });
  await asked(1, { attempts: [skipped, claude] });
  await asked(1, { attempts: [attempt] });
  await paid(1, await aTeam(), 40, "other");

  const { models, totals } = await readStats(database.db, all, 60);
  expect(totals.rescued).toBe(2);
  expect(models).toEqual([
    {
      ...{ provider: "claude", model: "other", attempts: 2, failed: 0, p50Ms: 70, p95Ms: 70 },
      ...{ microInr: 40, tokens: 100 },
    },
    {
      ...{ provider: "openai", model: "small", attempts: 2, failed: 1, p50Ms: 50, p95Ms: 50 },
      ...{ microInr: 0, tokens: 0 },
    },
  ]);
});

test("a check of the topics that failed isn't a rescue", async () => {
  const { all, asked } = aTimeOfItsOwn();
  const check = { ...attempt, purpose: "topic check" as const, error: "too slow" };
  await asked(1, { attempts: [check, { ...attempt }] });
  await asked(1, { status: 502, attempts: [{ ...attempt, error: "down" }] });

  expect((await readStats(database.db, all, 60)).totals.rescued).toBe(0);
  expect(await listTraces(database.db, { ...all, outcome: "rescued" }, 10)).toEqual([]);
});

test("says why requests weren't answered, the most common reason first", async () => {
  const { all, asked } = aTimeOfItsOwn();
  await asked(1);
  await asked(1, { status: 429, error: "rate_limit_exceeded" });
  for (let one = 0; one < 2; one++) await asked(1, { status: 502, error: "provider_error" });

  expect((await readStats(database.db, all, 60)).reasons).toEqual([
    { status: 502, error: "provider_error", requests: 2 },
    { status: 429, error: "rate_limit_exceeded", requests: 1 },
  ]);
});

test("without any requests, all is zero or unknown", async () => {
  const { all } = aTimeOfItsOwn();
  const { totals, steps, teams, models, reasons } = await readStats(database.db, all, 60);

  expect(totals).toMatchObject({ requests: 0, microInr: 0, tokens: 0, p50Ms: null, p95Ms: null });
  expect(steps).toHaveLength(3);
  expect([teams, models, reasons]).toEqual([[], [], []]);
});

test("lists requests by their outcome, the newest first", async () => {
  const { all, asked } = aTimeOfItsOwn();
  const teamId = await aTeam({ name: "ours" });
  const session = randomUUID();
  const broken = { ...attempt, error: "down" };
  const ids = {
    answered: await asked(1, { teamId, session }),
    rescued: await asked(2, { attempts: [broken, attempt] }),
    saved: await asked(3, { cache: "similar" }),
    refused: await asked(4, { status: 499 }),
    failed: await asked(5, { status: 500, session }),
  };
  const list = async (wanted: Partial<Parameters<typeof listTraces>[1]>, limit = 10) =>
    (await listTraces(database.db, { ...all, ...wanted }, limit)).map(({ trace }) => trace.id);

  expect(await list({})).toEqual(Object.values(ids).reverse());
  expect(await list({}, 2)).toEqual([ids.failed, ids.refused]);
  expect(await list({ session })).toEqual([ids.failed, ids.answered]);
  expect(await list({ team: teamId })).toEqual([ids.answered]);
  // A rescued request was answered by a model too.
  expect(await list({ outcome: "answered" })).toEqual([ids.rescued, ids.answered]);
  for (const outcome of ["rescued", "saved", "refused", "failed"] as const) {
    expect(await list({ outcome })).toEqual([ids[outcome]]);
  }
  expect(await findAnyTrace(database.db, ids.answered)).toMatchObject({
    ...{ trace: { id: ids.answered }, team: { name: "ours", isTest: false } },
  });
  expect(await findAnyTrace(database.db, ids.failed)).toMatchObject({ team: null });
  expect(await findAnyTrace(database.db, randomUUID())).toBeUndefined();
});

test("deletes old traces, and leaves the money alone", async () => {
  const day = 24 * 60 * 60 * 1000;
  const team = await aTeam();
  const { asked, paid, from } = aTimeOfItsOwn();
  const daysAgo = (days: number) => (Date.now() - days * day - from.getTime()) / 60_000;
  const [old, recent] = [await asked(daysAgo(91)), await asked(daysAgo(89))];
  await paid(daysAgo(91), team, 10);
  await deleteOldTraces(database.db, 90);

  expect(await findAnyTrace(database.db, old)).toBeUndefined();
  expect(await findAnyTrace(database.db, recent)).toBeDefined();
  const spent = await readStats(
    database.db,
    { from: new Date(Date.now() - 92 * day), to: new Date(), team },
    24 * 60,
  );
  expect(spent.totals.microInr).toBe(10);
});

test("names a team that had no name, and never renames one", async () => {
  const { db } = database;
  const key = `tk-${randomUUID()}`;
  await ensureTeam(db, key, {});
  await ensureTeam(db, key, { name: "agent" });
  await ensureTeam(db, key, { name: "other" });
  await aTeam({ name: "from a test", isTest: true });

  const { id } = (await findTeam(db, key)) ?? {};
  const teams = await listTeams(db, new Date(0));
  expect(teams).toContainEqual(expect.objectContaining({ id, name: "agent" }));
  expect(teams.map(({ name }) => name)).not.toContain("from a test");
});
