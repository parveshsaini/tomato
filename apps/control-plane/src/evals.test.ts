import { randomUUID } from "node:crypto";
import {
  claimEvalRun,
  createTeam,
  findTeam,
  leaveEvalRun,
  saveEvalResult,
  saveTraces,
} from "@tomato/db";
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

const one = (name: string, content = "Hi") => ({
  ...{ name, messages: [{ role: "user", content }], accept: [{ text: "yes" }] },
});
const wanted = { dataset: "questions", prompt: "p", versions: [1, 2], models: ["a", "b"] };

/** A team with a dataset of two cases, and a prompt with two versions. */
async function setUp() {
  const key = await createTeam(database.db, {});
  const headers = { authorization: `Bearer ${key}` };
  const get = (url: string) => app.inject({ url, headers });
  const post = (url: string, payload: object) =>
    app.inject({ method: "POST", url, headers, payload });
  const saved = await post("/api/datasets/questions/versions", { cases: [one("x"), one("y")] });
  expect(saved.json()).toEqual({ name: "questions", version: 1, cases: 2 });
  for (const text of ["1", "2"]) await post("/api/prompts/p/versions", { text });
  return { key, get, post };
}

test("a dataset has versions, and the newest is shown", async () => {
  const { get, post } = await setUp();
  const second = await post("/api/datasets/questions/versions", { cases: [one("z")] });

  expect(second.json()).toEqual({ name: "questions", version: 2, cases: 1 });
  expect((await get("/api/datasets")).json()).toEqual({
    datasets: [{ name: "questions", version: 2, cases: 1 }],
  });
  expect((await get("/api/datasets/questions")).json()).toMatchObject({
    ...{ name: "questions", version: 2, request: {} },
    cases: [{ name: "z" }],
  });
  await expect(
    database.db.$client.query("UPDATE datasets SET version = 9 WHERE version = 2"),
  ).rejects.toThrow("never changed");
});

test.each<[string, object, string]>([
  ["no cases", { cases: [] }, "cases"],
  ["personal data", { cases: [one("x", "I'm on 98765 43210")] }, "phone number"],
  ["a null character", { cases: [one("x", "a\0b")] }, "null character"],
])("refuses a dataset with %s", async (_name, content, words) => {
  const { post } = await setUp();
  const response = await post("/api/datasets/questions/versions", content);

  expect(response.statusCode).toBe(400);
  expect(response.json().message).toContain(words);
  expect(response.body).not.toContain("98765");
});

test("a run shows what each version and model did, from the traces", async () => {
  const { key, get, post } = await setUp();
  const { id, answers } = (await post("/api/evals", wanted)).json();
  expect(answers).toBe(8);
  const teamId = (await findTeam(database.db, key))?.id;

  /** One answer of version 1. */
  const save = async (
    caseName: string,
    model: string,
    result: object,
    trace?: { durationMs: number; costMicroInr: number },
  ) => {
    const requestId = randomUUID();
    if (trace) {
      const row = { id: requestId, teamId, startedAt: new Date(), status: 200, ...trace };
      await saveTraces(database.db, [row]);
    }
    await saveEvalResult(database.db, {
      ...{ runId: id, caseName, promptVersion: 1, model, requestId },
      ...result,
    });
  };
  await save("x", "a", { passed: true, output: "yes" }, { durationMs: 100, costMicroInr: 5 });
  await save("y", "a", { passed: false, output: "no" }, { durationMs: 900, costMicroInr: 7 });
  await save("x", "b", { error: "503 none" }, { durationMs: 9999, costMicroInr: 1 });
  // Its trace is still on the way.
  await save("y", "b", { passed: true, output: "yes" });

  const run = (await get(`/api/evals/${id}`)).json();
  expect(run).toMatchObject({ ...wanted, id, dataset_version: 1, cases: 2, finished_at: null });
  const nothing = { judged: 0, passed: 0, errors: 0, accuracy: null, cost_inr: 0 };
  const times = { p50_ms: null, p95_ms: null };
  expect(run.results).toEqual([
    {
      ...{ version: 1, model: "a", judged: 2, passed: 1, errors: 0, accuracy: 0.5 },
      ...{ p50_ms: 100, p95_ms: 900, cost_inr: 0.000012 },
    },
    // An error is no wrong answer, and how long it took says nothing about the model.
    {
      ...{ version: 1, model: "b", judged: 1, passed: 1, errors: 1, accuracy: 1 },
      ...{ ...times, cost_inr: 0.000001 },
    },
    { version: 2, model: "a", ...nothing, ...times },
    { version: 2, model: "b", ...nothing, ...times },
  ]);
  expect(run.answers).toHaveLength(4);
  expect(run.answers[1]).toEqual({
    ...{ case: "x", version: 1, model: "b", passed: null, output: null, error: "503 none" },
    request_id: expect.any(String),
  });

  await leaveEvalRun(database.db, id, { finished: true });
  expect((await get("/api/evals")).json().evals).toMatchObject([
    { id, finished_at: expect.any(String) },
  ]);
});

test("a run keeps the version of the dataset that it began with", async () => {
  const { get, post } = await setUp();
  const { id } = (await post("/api/evals", wanted)).json();
  await post("/api/datasets/questions/versions", { cases: [one("z")] });

  expect((await get(`/api/evals/${id}`)).json()).toMatchObject({ dataset_version: 1, cases: 2 });
  const older = await post("/api/evals", { ...wanted, dataset_version: 1 });
  expect(older.json().answers).toBe(8);
  expect((await post("/api/evals", wanted)).json().answers).toBe(4);
});

test.each<[string, object, number, string]>([
  ["another dataset", { dataset: "none" }, 404, "dataset"],
  ["a version of it that doesn't exist", { dataset_version: 2 }, 404, "dataset"],
  ["another prompt", { prompt: "none" }, 404, "version 1"],
  ["a missing version of the prompt", { versions: [1, 3] }, 404, "version 3"],
  ["no versions", { versions: [] }, 400, "versions"],
  ["no models", { models: [] }, 400, "models"],
])("doesn't start with %s", async (_name, change, status, words) => {
  const { get, post } = await setUp();
  const response = await post("/api/evals", { ...wanted, ...change });

  expect(response.statusCode).toBe(status);
  expect(response.json().message).toContain(words);
  expect((await get("/api/evals")).json()).toEqual({ evals: [] });
});

test("asks for each version and model once, even if they are named twice", async () => {
  const { post } = await setUp();
  const response = await post("/api/evals", { ...wanted, versions: [1, 1], models: ["a", "a"] });

  expect(response.json().answers).toBe(2);
});

test("a run can't be too large, and a team can't have too many", async () => {
  const { post } = await setUp();
  const cases = Array.from({ length: 200 }, (_, place) => one(String(place)));
  await post("/api/datasets/many/versions", { cases });
  const models = ["a", "b", "c"];
  const large = await post("/api/evals", { ...wanted, dataset: "many", models });
  expect(large.statusCode).toBe(400);
  expect(large.json().message).toContain("1200");

  for (let run = 0; run < 3; run++) {
    expect((await post("/api/evals", wanted)).statusCode).toBe(200);
  }
  expect((await post("/api/evals", wanted)).statusCode).toBe(409);
});

test("nobody sees or uses another team's datasets and runs", async () => {
  const [mine, other] = [await setUp(), await setUp()];
  await mine.post("/api/datasets/secret/versions", { cases: [one("x")] });
  const { id } = (await mine.post("/api/evals", wanted)).json();

  expect((await other.get("/api/datasets/secret")).statusCode).toBe(404);
  expect((await other.get(`/api/evals/${id}`)).statusCode).toBe(404);
  expect((await other.get("/api/evals/nonsense")).statusCode).toBe(404);
  expect((await other.get("/api/evals")).json()).toEqual({ evals: [] });
  expect((await other.post("/api/evals", { ...wanted, dataset: "secret" })).statusCode).toBe(404);
  for (const url of ["/api/datasets", "/api/datasets/x", "/api/evals", `/api/evals/${id}`]) {
    expect((await app.inject(url)).statusCode).toBe(401);
  }
});

test("two datasets saved at the same moment get two numbers", async () => {
  const { post } = await setUp();
  const saved = await Promise.all(
    Array.from({ length: 5 }, () => post("/api/datasets/d/versions", { cases: [one("x")] })),
  );

  expect(saved.map((response) => response.json().version).sort()).toEqual([1, 2, 3, 4, 5]);
});

test("the oldest run is taken first", async () => {
  while (await claimEvalRun(database.db));
  const { post } = await setUp();
  const first = (await post("/api/evals", wanted)).json();
  const second = (await post("/api/evals", wanted)).json();

  expect((await claimEvalRun(database.db))?.id).toBe(first.id);
  expect((await claimEvalRun(database.db))?.id).toBe(second.id);
});
