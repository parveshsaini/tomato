import { randomUUID } from "node:crypto";
import { connect, findTeam, saveSpend, createTeam as saveTeam, saveTraces } from "@tomato/db";
import { createTestDatabase } from "@tomato/db/testing";
import { startOfMonth } from "@tomato/shared/period";
import type { Trace } from "@tomato/shared/trace-queue";
import type { InjectOptions } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { createControlPlane } from "./server.ts";

const noLimits = { rpm: null, budget: null, topics: [], isTest: true };

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let app: ReturnType<typeof createControlPlane>;

beforeAll(async () => {
  database = await createTestDatabase();
  app = createControlPlane({ db: database.db, evalHooksEnabled: true });
});

afterAll(async () => {
  await app.close();
  await database.drop();
});

function createTeam(request: InjectOptions) {
  return app.inject({ method: "POST", url: "/api/eval/team", ...request });
}

/** Reads the newest team straight from Postgres, with money in millionths of a rupee. */
async function newestTeam() {
  const { rows } = await database.db.$client.query(`
    SELECT requests_per_minute AS rpm, budget_micro_inr::float8 AS budget,
           blocked_topics AS topics, is_test AS "isTest"
    FROM teams JOIN api_keys ON team_id = teams.id
    ORDER BY teams.created_at DESC LIMIT 1`);
  return rows[0];
}

async function countTeams() {
  const { rows } = await database.db.$client.query("SELECT count(*)::int AS count FROM teams");
  return rows[0].count as number;
}

test.each<[string, InjectOptions]>([
  ["no body", {}],
  ["no body, marked as JSON", { headers: { "content-type": "application/json" } }],
  ["an empty form, as curl -d '' sends", form("")],
  ["the body null", { headers: { "content-type": "application/json" }, payload: "null" }],
  ["an empty object", { payload: {} }],
  ["nulls", { payload: { rpm: null, budget_inr: null, blocked_topics: null } }],
])("%s makes a team without limits", async (_name, request) => {
  const response = await createTeam(request);

  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({ api_key: expect.stringMatching(/^tomato_[\w-]{43}$/) });
  expect(await newestTeam()).toEqual(noLimits);
});

test.each([
  [{ rpm: 0 }, { rpm: 0 }],
  [{ budget_inr: 0 }, { budget: 0 }],
  [{ rpm: 60 }, { rpm: 60 }],
  [{ budget_inr: 10.5 }, { budget: 10_500_000 }],
  // 2.01 * 1,000,000 is 2,009,999.9999999998 in floating point.
  [{ budget_inr: 2.01 }, { budget: 2_010_000 }],
  [{ budget_inr: 0.000001 }, { budget: 1 }],
  [{ budget_inr: 1_000_000_000 }, { budget: 1_000_000_000_000_000 }],
  [{ blocked_topics: ["  politics ", "धर्म"] }, { topics: ["politics", "धर्म"] }],
  [{ blocked_topics: ["calls to 98765 43210"] }, { topics: ["calls to [PHONE]"] }],
  [{ something_new: true }, {}],
])("%j is saved as %j", async (settings, saved) => {
  expect((await createTeam({ payload: settings })).statusCode).toBe(200);

  expect(await newestTeam()).toEqual({ ...noLimits, ...saved });
});

test("reads JSON sent without its content type, as curl -d does", async () => {
  expect((await createTeam(form('{"rpm": 7}'))).statusCode).toBe(200);

  expect(await newestTeam()).toEqual({ ...noLimits, rpm: 7 });
});

test.each([
  ['{"rpm": -1}', "rpm"],
  ['{"rpm": "60"}', "rpm"],
  ['{"rpm": 1.5}', "rpm"],
  ['{"rpm": 3000000000}', "rpm"],
  ['{"budget_inr": -0.01}', "budget_inr"],
  ['{"budget_inr": "100"}', "budget_inr"],
  ['{"budget_inr": 1000000001}', "budget_inr"],
  ['{"budget_inr": 1e999}', "budget_inr"],
  ['{"blocked_topics": "politics"}', "blocked_topics"],
  ['{"blocked_topics": [" "]}', "blocked_topics"],
  ['{"blocked_topics": [null]}', "blocked_topics"],
  // Postgres can't store this character, so it would end as a 500.
  ['{"blocked_topics": ["a\\u0000b"]}', "blocked_topics"],
  ["[]", "expected object"],
  ['"politics"', "expected object"],
  ['{"rpm": ', "JSON"],
])("refuses %s and says why", async (payload, reason) => {
  const before = await countTeams();

  const response = await createTeam({ headers: { "content-type": "application/json" }, payload });

  expect(response.statusCode).toBe(400);
  expect(response.json().message).toContain(reason);
  expect(await countTeams()).toBe(before);
});

test.each([
  ["51 topics", Array(51).fill("politics")],
  ["a topic of 201 letters", ["x".repeat(201)]],
])("refuses %s, because every topic adds to the cost of a check", async (_name, topics) => {
  expect((await createTeam({ payload: { blocked_topics: topics } })).statusCode).toBe(400);
});

test("lists the providers", async () => {
  const response = await app.inject("/api/eval/providers");

  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({ providers: ["openai", "gemini", "claude"] });
});

test("the hooks don't exist when they are switched off", async () => {
  const before = await countTeams();
  const closed = createControlPlane({ db: database.db, evalHooksEnabled: false });

  const created = await closed.inject({ method: "POST", url: "/api/eval/team", payload: {} });

  expect(created.statusCode).toBe(404);
  expect((await closed.inject("/api/eval/providers")).statusCode).toBe(404);
  expect(await countTeams()).toBe(before);
});

test("the health check answers without Postgres, and with the hooks switched off", async () => {
  const db = connect("postgres://someone@127.0.0.1:1/private");
  const app = createControlPlane({ db, evalHooksEnabled: false });

  expect((await app.inject("/health")).statusCode).toBe(200);
});

test("a database failure gives a 500 that reveals nothing about our setup", async () => {
  const db = connect("postgres://someone@127.0.0.1:1/private");
  const broken = createControlPlane({ db, evalHooksEnabled: true });

  const response = await broken.inject({ method: "POST", url: "/api/eval/team", payload: {} });

  expect(response.statusCode).toBe(500);
  expect(response.body).not.toMatch(/insert|begin|127\.0\.0\.1|ECONNREFUSED|private/i);
});

test("carries on after Postgres drops every connection", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  await createTeam({});

  // Only this file's connections, and from outside, as a restart would.
  const { rows } = await database.db.$client.query("SELECT current_database() AS name");
  const outside = connect("postgres://postgres@127.0.0.1:5440/postgres");
  await outside.$client.query(
    "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1",
    [rows[0].name],
  );
  await outside.$client.end();
  await vi.waitFor(() => expect(log).toHaveBeenCalled());

  expect((await createTeam({})).statusCode).toBe(200);
});

/** What curl sends with -d, unless it is told otherwise. */
function form(payload: string): InjectOptions {
  return { headers: { "content-type": "application/x-www-form-urlencoded" }, payload };
}

describe("a trace", () => {
  const id = randomUUID();
  let key: string;

  beforeAll(async () => {
    key = (await createTeam({})).json().api_key;
    const team = await findTeam(database.db, key);
    await saveTraces(database.db, [
      { id, teamId: team?.id, startedAt: new Date(0), status: 499, durationMs: 5, stream: true },
    ]);
  });

  const lookUp = (id: string, authorization = `Bearer ${key}`) =>
    app.inject({ url: `/api/traces/${id}`, headers: { authorization } });

  test.each(["", "chatcmpl-"])(
    "shows null for what isn't known, with the ID %j...",
    async (start) => {
      const response = await lookUp(start + id);

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        id,
        started_at: "1970-01-01T00:00:00.000Z",
        requested_model: null,
        route: null,
        attempts: [],
        provider: null,
        model: null,
        stream: true,
        status: 499,
        error: null,
        duration_ms: 5,
        first_token_ms: null,
        prompt_tokens: null,
        completion_tokens: null,
        cost_inr: null,
        cache: null,
      });
    },
  );

  test("shows what each attempt was for and what it cost in rupees, and marks an estimate", async () => {
    const id = randomUUID();
    const team = await findTeam(database.db, key);
    const attempt = { provider: "openai", model: "gpt-6-luna", reason: "cheapest", durationMs: 7 };
    await saveTraces(database.db, [
      {
        ...{ id, teamId: team?.id, startedAt: new Date(), status: 200, durationMs: 9 },
        attempts: [
          {
            ...{ ...attempt, purpose: "topic check", error: "openai broke off its answer" },
            ...{ costMicroInr: 250, estimated: true },
          },
          { ...attempt, reason: "retry", costMicroInr: 856 },
          { ...attempt, reason: "from before costs were recorded" },
        ],
        costMicroInr: 1106,
      },
    ]);
    const { cost_inr, attempts } = (await lookUp(id)).json();

    expect(cost_inr).toBe(0.001106);
    expect(attempts).toMatchObject([
      {
        ...{ purpose: "topic check", error: "openai broke off its answer" },
        ...{ cost_inr: 0.00025, cost_estimated: true },
      },
      { purpose: "answer", error: null, cost_inr: 0.000856, cost_estimated: false },
      { cost_inr: null, cost_estimated: false },
    ]);
  });

  test("without a team can't be seen by anyone", async () => {
    const id = randomUUID();
    await saveTraces(database.db, [{ id, startedAt: new Date(), status: 401, durationMs: 1 }]);

    expect((await lookUp(id)).statusCode).toBe(404);
    expect((await lookUp(id, "Bearer nobody")).statusCode).toBe(401);
    expect((await lookUp(id, "")).statusCode).toBe(401);
  });

  test("can be looked up when the test endpoints are off", async () => {
    const other = createControlPlane({ db: database.db, evalHooksEnabled: false });
    const headers = { authorization: `Bearer ${key}` };

    expect((await other.inject({ url: `/api/traces/${id}`, headers })).statusCode).toBe(200);
    await other.close();
  });
});

describe("a team's routes", () => {
  let authorization: string;

  beforeEach(async () => {
    authorization = `Bearer ${(await createTeam({})).json().api_key}`;
  });

  const save = (name: string, payload?: InjectOptions["payload"]) =>
    app.inject({ method: "PUT", url: `/api/routes/${name}`, headers: { authorization }, payload });
  const list = async () =>
    (await app.inject({ url: "/api/routes", headers: { authorization } })).json().routes;

  test("start with the default, which prefers the cheapest", async () => {
    expect(await list()).toEqual([{ name: "default", policy: "cheapest" }]);
  });

  test("can be added and changed, and the default as well", async () => {
    const first = await save("support-chat", { policy: "fastest" });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ name: "support-chat", policy: "fastest" });
    await save("support-chat", { policy: "best-quality" });
    await save("default", { policy: "fastest" });

    expect(await list()).toEqual([
      { name: "default", policy: "fastest" },
      { name: "support-chat", policy: "best-quality" },
    ]);
  });

  test("take their name from the address, whatever the body says", async () => {
    await save("chat", { policy: "fastest", name: "other", teamId: randomUUID() });

    expect(await list()).toContainEqual({ name: "chat", policy: "fastest" });
  });

  test.each<[string, string, InjectOptions["payload"]]>([
    ["an unknown policy", "chat", { policy: "luckiest" }],
    ["no policy", "chat", {}],
    ["no body", "chat", undefined],
    ["the body null", "chat", "null"],
    ["a list", "chat", ["fastest"]],
    ["a name with a space", "my%20chat", { policy: "fastest" }],
    ["a name with a null character", "a%00b", { policy: "fastest" }],
    ["a name that is too long", "x".repeat(51), { policy: "fastest" }],
    // The gateway would never find it, because it redacts the names that callers send.
    ["a name that is personal data", "ABCPE1234F", { policy: "fastest" }],
  ])("refuse %s", async (_name, name, payload) => {
    expect((await save(name, payload)).statusCode).toBe(400);
    expect(await list()).toHaveLength(1);
  });

  test("end at fifty, but those can still be changed", async () => {
    for (let i = 0; i < 50; i++) await save(`route-${i}`, { policy: "fastest" });

    expect((await save("one-more", { policy: "fastest" })).statusCode).toBe(400);
    expect((await save("route-7", { policy: "cheapest" })).statusCode).toBe(200);
  });

  test("need a key", async () => {
    authorization = "Bearer nobody";

    expect((await save("chat", { policy: "fastest" })).statusCode).toBe(401);
    expect((await app.inject("/api/routes")).statusCode).toBe(401);
  });
});

describe("a team's usage", () => {
  const month = startOfMonth(new Date());
  const lookUp = async (key: string, target = app) =>
    target.inject({ url: "/api/usage", headers: { authorization: `Bearer ${key}` } });

  async function spend(key: string, costMicroInr: number, startedAt = month) {
    const teamId = (await findTeam(database.db, key))?.id ?? "";
    await saveSpend(database.db, [
      {
        ...{ requestId: randomUUID(), attempt: 1, teamId, startedAt, provider: "openai" },
        ...{ model: "gpt-6-luna", inputTokens: 17, cachedTokens: 8, cacheWriteTokens: 0 },
        ...{ outputTokens: 15, estimated: false, usdToInr: 93, costMicroInr },
      },
    ]);
  }

  test("starts at zero, without a budget", async () => {
    const response = await lookUp((await createTeam({})).json().api_key);

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      since: month.toISOString(),
      ...{ spent_inr: 0, budget_inr: null, tokens: 0, budget_tokens: null },
      cache: { hits: 0, misses: 0, hit_rate: null },
    });
  });

  test("shows how often this month's questions were answered from the cache", async () => {
    const [key, other] = [await saveTeam(database.db, {}), await saveTeam(database.db, {})];
    const save = async (apiKey: string, cache?: Trace["cache"], startedAt = new Date()) =>
      saveTraces(database.db, [
        {
          ...{ id: randomUUID(), teamId: (await findTeam(database.db, apiKey))?.id, startedAt },
          ...{ status: 200, durationMs: 1, cache },
        },
      ]);
    for (const cache of ["exact", "exact", "similar", "miss", "skip", undefined] as const) {
      await save(key, cache);
    }
    await save(key, "miss", new Date(month.getTime() - 1));
    await save(other, "miss");

    expect((await lookUp(key)).json().cache).toEqual({ hits: 3, misses: 1, hit_rate: 0.75 });
    expect((await lookUp(other)).json().cache).toEqual({ hits: 0, misses: 1, hit_rate: 0 });
  });

  test("adds up this month, and shows the budgets, which can be zero", async () => {
    const key = await saveTeam(database.db, { budgetMicroInr: 2_500_000, budgetTokens: 0 });
    await spend(key, 856);
    await spend(key, 1_000_000);
    await spend(key, 7, new Date(month.getTime() - 1));
    await spend(await saveTeam(database.db, {}), 9);

    expect((await lookUp(key)).json()).toMatchObject({
      ...{ spent_inr: 1.000856, budget_inr: 2.5, tokens: 64, budget_tokens: 0 },
    });
  });

  test("needs a key, and can be seen when the test endpoints are off", async () => {
    const other = createControlPlane({ db: database.db, evalHooksEnabled: false });

    expect((await app.inject("/api/usage")).statusCode).toBe(401);
    expect((await lookUp("nobody")).statusCode).toBe(401);
    expect((await lookUp(await saveTeam(database.db, {}), other)).statusCode).toBe(200);
    await other.close();
  });
});
