import { randomUUID } from "node:crypto";
import { createTeam, findTeam, findTrace } from "@tomato/db";
import { createTestDatabase } from "@tomato/db/testing";
import type { Spend } from "@tomato/shared/spend-queue";
import { createTestQueue } from "@tomato/shared/testing";
import type { Trace } from "@tomato/shared/trace-queue";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { startSpendWorker, startTraceWorker } from "./worker.ts";

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let queue: Awaited<ReturnType<typeof createTestQueue>>;
let teamId: string;
let log: ReturnType<typeof vi.spyOn>;
const cleanUps: (() => unknown)[] = [];

beforeAll(async () => {
  database = await createTestDatabase();
  const team = await findTeam(database.db, await createTeam(database.db, {}));
  teamId = team?.id ?? "";
});

beforeEach(async () => {
  queue = await createTestQueue();
  log = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(async () => {
  for (const cleanUp of cleanUps.splice(0).reverse()) await cleanUp();
  await queue.drop();
  vi.restoreAllMocks();
});

afterAll(() => database.drop());

function startWorker() {
  const worker = startTraceWorker({ db: database.db, queue: queue.address, retryAfter: 200 });
  cleanUps.push(() => worker.close());
  return worker;
}

const newTrace = (fields: Partial<Trace> = {}): Trace => ({
  id: randomUUID(),
  teamId,
  startedAt: new Date("2026-12-24T10:00:00.123Z"),
  status: 200,
  durationMs: 12,
  ...fields,
});

const send = (event: unknown) =>
  queue.redis.xAdd(queue.address.name, "*", {
    trace: typeof event === "string" ? event : JSON.stringify(event),
  });

const saved = ({ id }: Trace) => findTrace(database.db, teamId, id);

async function expectSaved(...traces: Trace[]) {
  await vi.waitFor(
    async () => {
      for (const trace of traces) expect(await saved(trace)).toMatchObject({ id: trace.id });
    },
    { timeout: 5000 },
  );
}

/** Counts what waits, including what a worker took and never finished. */
const waiting = () => queue.redis.xLen(queue.address.name);

test("saves every field, and takes the event out of the queue", async () => {
  startWorker();
  const trace = newTrace({
    session: randomUUID(),
    requestedModel: "auto",
    route: "default",
    prompt: "support-chat",
    promptVersion: 2,
    abTest: randomUUID(),
    abOption: "b",
    attempts: [
      {
        ...{ provider: "gemini", model: "x", reason: "fastest", error: "gemini hung up" },
        ...{ durationMs: 3, costMicroInr: 5, estimated: true, purpose: "topic check" },
      },
      { provider: "openai", model: "gpt-6-luna", reason: "fallback", durationMs: 9 },
    ],
    provider: "openai",
    model: "gpt-6-luna",
    stream: true,
    error: "openai took too long",
    firstTokenMs: 0,
    promptTokens: 7,
    completionTokens: 3,
    costMicroInr: 900,
    cache: "similar",
  });
  await send(trace);
  await expectSaved(trace);

  expect(await saved(trace)).toEqual(trace);
  await vi.waitFor(async () => expect(await waiting()).toBe(0));
  expect(log).not.toHaveBeenCalled();
});

test("saves a trace without a team, for a request with a wrong key", async () => {
  startWorker();
  const trace = newTrace({ teamId: undefined, status: 401 });
  await send(trace);

  await vi.waitFor(async () => {
    const { rows } = await database.db.$client.query(
      "SELECT status, team_id FROM traces WHERE id = $1",
      [trace.id],
    );
    expect(rows).toEqual([{ status: 401, team_id: null }]);
  });
});

test("the same event twice makes one row, in one batch or in two", async () => {
  const trace = newTrace();
  const other = newTrace();
  await send(trace);
  await send(trace);
  startWorker();
  await expectSaved(trace);
  await send(trace);
  await send(other);
  await expectSaved(other);

  await vi.waitFor(async () => expect(await waiting()).toBe(0));
  expect(log).not.toHaveBeenCalled();
});

test.each<[string, unknown]>([
  ["isn't JSON", "9876543210 called"],
  ["isn't an object", "null"],
  ["lacks a field", { id: "9876543210" }],
  ["names a team that doesn't exist", newTrace({ teamId: randomUUID() })],
  ["holds a character that Postgres can't store", newTrace({ requestedModel: "a\0b" })],
  ["holds a number too large for its column", newTrace({ durationMs: 3_000_000_000 })],
])("an event that %s doesn't take the others with it", async (_name, broken) => {
  const [before, after] = [newTrace(), newTrace()];
  await send(before);
  await send(broken);
  await queue.redis.xAdd(queue.address.name, "*", { something: "else" });
  await send(after);
  startWorker();

  await expectSaved(before, after);
  // Both broken ones are gone too. Otherwise they would come back forever.
  await vi.waitFor(async () => expect(await waiting()).toBe(0));
  expect(log).toHaveBeenCalledTimes(2);
  expect(log.mock.calls.join()).not.toContain("9876543210");
});

test("saves what arrived while it was stopped", async () => {
  await startWorker().close();
  const traces = Array.from({ length: 250 }, () => newTrace());
  await Promise.all(traces.map(send));
  startWorker();

  await expectSaved(...traces);
});

test("finishes what another worker took before it crashed", async () => {
  const { name } = queue.address;
  await startWorker().close();
  const trace = newTrace();
  await send(trace);
  // Takes the event, and is never heard of again.
  await queue.redis.xReadGroup("trace-worker", "crashed", { key: name, id: ">" });
  startWorker();

  await expectSaved(trace);
  await vi.waitFor(async () => expect(await waiting()).toBe(0));
});

test("keeps everything while Postgres can't save it, and saves it afterwards", async () => {
  // Fails every attempt at once. After a time limit, Postgres might still finish the work.
  await database.db.$client.query("ALTER TABLE traces RENAME TO away");
  const traces = [newTrace(), newTrace()];
  await Promise.all(traces.map(send));
  startWorker();

  await vi.waitFor(() => expect(log).toHaveBeenCalled(), { timeout: 3000 });
  await database.db.$client.query("ALTER TABLE away RENAME TO traces");
  await expectSaved(...traces);
  await vi.waitFor(async () => expect(await waiting()).toBe(0));
  // Says what is wrong, without repeating the whole query.
  expect(log.mock.calls[0]?.join(" ")).toMatch(/trying again: relation "traces" does not exist$/);
});

test("carries on after Redis lost everything", async () => {
  startWorker();
  const before = newTrace();
  await send(before);
  await expectSaved(before);
  await queue.redis.del(queue.address.name);
  const after = newTrace();
  await send(after);

  await expectSaved(after);
});

test("stops quickly when Redis can't be reached", async () => {
  const worker = startTraceWorker({
    db: database.db,
    queue: { url: "redis://127.0.0.1:1" },
  });
  const start = performance.now();
  await worker.close();

  expect(performance.now() - start).toBeLessThan(5000);
});

describe("spend", () => {
  function startWorker() {
    const worker = startSpendWorker({ db: database.db, queue: queue.address, retryAfter: 200 });
    cleanUps.push(() => worker.close());
  }

  const newSpend = (fields: Partial<Spend> = {}): Spend => ({
    ...{ requestId: randomUUID(), attempt: 1, teamId, startedAt: new Date("2026-12-24T10:00Z") },
    ...{ provider: "openai", model: "gpt-6-luna", inputTokens: 17, cachedTokens: 3 },
    ...{ cacheWriteTokens: 2, outputTokens: 15, estimated: false, usdToInr: 93, costMicroInr: 856 },
    ...fields,
  });

  const send = (event: unknown) =>
    queue.redis.xAdd(queue.address.name, "*", { spend: JSON.stringify(event) });

  async function saved(...spend: Spend[]) {
    const { rows } = await database.db.$client.query(
      `SELECT provider, model, attempt, estimated, team_id AS "teamId", request_id AS "requestId",
              started_at AS "startedAt", input_tokens AS "inputTokens", usd_to_inr AS "usdToInr",
              cached_tokens AS "cachedTokens", cache_write_tokens AS "cacheWriteTokens",
              output_tokens AS "outputTokens", cost_micro_inr::float8 AS "costMicroInr"
       FROM usage_ledger WHERE request_id = ANY($1) ORDER BY cost_micro_inr`,
      [spend.map(({ requestId }) => requestId)],
    );
    return rows;
  }

  test("reaches the ledger with every field, and once although it was sent twice", async () => {
    const first = newSpend();
    const second = { ...first, attempt: 2, estimated: true, costMicroInr: 1000 };
    for (const event of [first, second, first]) await send(event);
    startWorker();

    await vi.waitFor(async () => expect(await waiting()).toBe(0), { timeout: 5000 });
    expect(await saved(first)).toEqual([first, second]);
    expect(log).not.toHaveBeenCalled();
  });

  test("that Postgres refuses is in the log as a whole, and the rest is saved", async () => {
    const [before, after] = [newSpend(), newSpend()];
    const broken = newSpend({ teamId: randomUUID(), costMicroInr: 4321 });
    for (const event of [before, broken, after]) await send(event);
    startWorker();

    await vi.waitFor(async () => expect(await waiting()).toBe(0), { timeout: 5000 });
    expect(await saved(before, broken, after)).toHaveLength(2);
    expect(log).toHaveBeenCalledTimes(1);
    // So that it can still be added by hand.
    for (const part of [broken.requestId, broken.teamId, "4321"]) {
      expect(log.mock.calls.join()).toContain(part);
    }
  });
});
