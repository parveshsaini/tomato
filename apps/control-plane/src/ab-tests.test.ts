import { randomUUID } from "node:crypto";
import { createTeam, findTeam, saveTraces } from "@tomato/db";
import { createTestDatabase } from "@tomato/db/testing";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createControlPlane } from "./server.ts";

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let app: ReturnType<typeof createControlPlane>;

beforeAll(async () => {
  database = await createTestDatabase();
  app = createControlPlane({ db: database.db, evalHooksEnabled: false });
});
afterAll(async () => {
  await app.close();
  await database.drop();
});

const models = { model_a: "small", model_b: "large" };

async function setUp() {
  const key = await createTeam(database.db, {});
  const headers = { authorization: `Bearer ${key}` };
  const read = async () => (await app.inject({ url: "/api/ab-tests", headers })).json().ab_tests;
  const post = (payload: object, path = "") =>
    app.inject({ method: "POST", url: `/api/ab-tests${path}`, headers, payload });
  const running = async () => (await findTeam(database.db, key))?.abTests;
  return { headers, read, post, running };
}

test("splits every request in two halves, unless the team says otherwise", async () => {
  const { read, post, running } = await setUp();
  const response = await post(models);

  expect(response.statusCode).toBe(200);
  expect(response.json()).toMatchObject({ route: "default", ...models, percent_b: 50 });
  expect((await running())?.get("default")).toMatchObject({ percentB: 50 });
  expect(await read()).toMatchObject([
    {
      ...{ id: response.json().id, route: "default", ended_at: null },
      options: [
        { option: "a", model: "small", percent: 50, requests: 0, p50_ms: null },
        { option: "b", model: "large", percent: 50, requests: 0, cost_inr_per_answer: null },
      ],
    },
  ]);
});

test("shows what came of each option, in rupees", async () => {
  const { read, post } = await setUp();
  const { id: abTest } = (await post({ ...models, percent_b: 10 })).json();
  await saveTraces(database.db, [
    {
      ...{ id: randomUUID(), startedAt: new Date(), status: 200, durationMs: 700, stream: true },
      ...{ abTest, abOption: "b", model: "large", cache: "skip", costMicroInr: 1500 },
    },
  ]);

  expect((await read())[0].options[1]).toEqual({
    ...{ option: "b", model: "large", percent: 10 },
    ...{ requests: 1, answered: 1, fell_back: 0, failed: 0 },
    ...{ p50_ms: 700, p95_ms: 700, cost_inr_per_answer: 0.0015 },
  });
});

test("ends once, and then the route can have another", async () => {
  const { read, post, running } = await setUp();
  const { id } = (await post(models)).json();
  const again = await post(models);
  expect(again.statusCode).toBe(409);
  expect(again.json().message).toContain("running");

  expect((await post({}, `/${id}/end`)).statusCode).toBe(200);
  expect((await running())?.size).toBe(0);
  expect((await read())[0].ended_at).not.toBeNull();
  expect((await post({}, `/${id}/end`)).statusCode).toBe(404);
  expect((await post(models)).statusCode).toBe(200);
});

test.each<[string, object, number]>([
  ["the same model twice", { model_a: "small", model_b: "small" }, 400],
  ["one model", { model_a: "small" }, 400],
  ["nobody for model B", { ...models, percent_b: 0 }, 400],
  ["everybody for model B", { ...models, percent_b: 100 }, 400],
  ["half a percent", { ...models, percent_b: 0.5 }, 400],
  ["a route that isn't there", { ...models, route: "support" }, 404],
  ["a phone number for a model", { ...models, model_b: "9876543210" }, 400],
])("%s is refused", async (_name, payload, status) => {
  const { read, post } = await setUp();

  expect((await post(payload)).statusCode).toBe(status);
  expect(await read()).toEqual([]);
});

test("nobody sees or ends the test of another team", async () => {
  const [mine, theirs] = [await setUp(), await setUp()];
  const { id } = (await theirs.post(models)).json();

  expect(await mine.read()).toEqual([]);
  expect((await mine.post({}, `/${id}/end`)).statusCode).toBe(404);
  expect((await mine.post({}, "/nonsense/end")).statusCode).toBe(404);
  expect((await theirs.running())?.size).toBe(1);
  expect((await app.inject("/api/ab-tests")).statusCode).toBe(401);
});
