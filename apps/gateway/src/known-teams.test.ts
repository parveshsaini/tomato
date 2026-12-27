import { setTimeout as sleep } from "node:timers/promises";
import { createTeam, type Database, hashKey } from "@tomato/db";
import { createTestDatabase } from "@tomato/db/testing";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { openKnownTeams } from "./known-teams.ts";

let database: Awaited<ReturnType<typeof createTestDatabase>>;

beforeAll(async () => {
  database = await createTestDatabase();
});
beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => {}));
afterEach(() => void vi.useRealTimers());
afterAll(() => database.drop());

/** A Postgres that can be taken away: it refuses, or says nothing. */
function setUp(options: Partial<Parameters<typeof openKnownTeams>[0]> = {}) {
  let state: "up" | "refuses" | "silent" = "up";
  const query = (...args: unknown[]) => {
    if (state === "refuses") return Promise.reject(new Error("connection refused"));
    if (state === "silent") return new Promise(() => {});
    return Reflect.apply(database.db.$client.query, database.db.$client, args);
  };
  const { select } = database.db;
  const db = new Proxy(database.db, {
    get(target, name) {
      if (name !== "select") return Reflect.get(target, name);
      return (...args: unknown[]) => {
        if (state === "up") return Reflect.apply(select, target, args);
        // Whatever is asked for ends in the same way.
        const asked: unknown = new Proxy(() => {}, {
          get: (_target, step) =>
            step === "then" ? (...then: []) => query().then(...then) : () => asked,
        });
        return asked;
      };
    },
  }) as Database;
  const find = openKnownTeams({ db, patience: 50, ...options });
  return {
    find,
    become: (next: typeof state) => {
      state = next;
    },
  };
}

test.each(["refuses", "silent"] as const)(
  "a team we know goes on while Postgres is away: %s",
  async (state) => {
    const { find, become } = setUp();
    const key = await createTeam(database.db, { requestsPerMinute: 7 });
    const before = await find(key);
    expect(before).toMatchObject({ requestsPerMinute: 7 });
    become(state);

    expect(await find(key)).toEqual(before);
    become("up");
    expect(await find(key)).toEqual(before);
  },
);

test("a key we don't know isn't called wrong while Postgres is away", async () => {
  const { find, become } = setUp();
  const key = await createTeam(database.db, {});
  become("refuses");
  await expect(find(key)).rejects.toThrow("connection refused");
});

test("a key that was taken back is forgotten too", async () => {
  const { find, become } = setUp();
  const key = await createTeam(database.db, {});
  await find(key);
  await database.db.$client.query("DELETE FROM api_keys WHERE key_hash = $1", [hashKey(key)]);

  expect(await find(key)).toBeUndefined();
  become("refuses");
  await expect(find(key)).rejects.toThrow();
});

test("a new limit counts at once, because Postgres is asked every time", async () => {
  const { find } = setUp();
  const key = await createTeam(database.db, { requestsPerMinute: 7 });
  await find(key);
  await database.db.$client.query("UPDATE api_keys SET requests_per_minute = 9");
  expect(await find(key)).toMatchObject({ requestsPerMinute: 9 });
});

test("a team is remembered for a time, and each request makes that longer", async () => {
  const { find, become } = setUp({ keepFor: 200 });
  const key = await createTeam(database.db, {});
  await find(key);
  await sleep(150);
  await find(key);
  become("refuses");
  await sleep(150);
  expect(await find(key)).toBeDefined();
  await sleep(100);
  await expect(find(key)).rejects.toThrow();
});

test("remembers only so many, and forgets the longest unused first", async () => {
  const { find, become } = setUp({ most: 2 });
  const keys = await Promise.all([1, 2, 3].map(() => createTeam(database.db, {})));
  const [first = "", second = "", third = ""] = keys;
  for (const key of [first, second, first, third]) await find(key);
  become("refuses");

  expect(await find(first)).toBeDefined();
  expect(await find(third)).toBeDefined();
  await expect(find(second)).rejects.toThrow();
});
