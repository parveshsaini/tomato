import { expect, test, vi } from "vitest";
import { ask, chaos, chat, createTeam, expectOk, findTrace, http, post, user } from "./client.ts";
import { findUsualProvider } from "./scenarios.ts";

type Option = { option: string; model: string } & Record<
  "percent" | "requests" | "answered" | "fell_back" | "failed" | "p50_ms" | "cost_inr_per_answer",
  number
>;

/** A team that splits its requests between the two models that would answer first. */
async function setUp() {
  const key = await createTeam();
  const headers = { authorization: `Bearer ${key}` };
  const { name, model, substitute } = await findUsualProvider(key);
  const start = () => post("/api/ab-tests", { model_a: model, model_b: substitute }, headers);
  const response = await start();
  await expectOk(response);
  const { id } = await response.json();
  const read = async (): Promise<Option[]> =>
    (await (await http("/api/ab-tests", { headers })).json()).ab_tests[0].options;
  const end = () => post(`/api/ab-tests/${id}/end`, {}, headers);
  // Not a model by its name, or there is nothing to choose.
  const say = (person: string) => ({
    ...{ model: "auto", messages: [user("Say hello")], user: person },
  });
  /** The first person who gets this model. */
  const someoneWith = async (wanted: string) => {
    for (let i = 0; i < 20; i++) {
      const person = `customer-${i}`;
      if ((await ask(key, say(person))).model === wanted) return person;
    }
    throw new Error(`None of 20 people got ${wanted}`);
  };
  return { key, id, name, model, substitute, start, read, end, say, someoneWith };
}

test("each user stays with one of two models, until the test ends", async () => {
  const { key, id, model, substitute, start, end, say, someoneWith } = await setUp();
  const people = [await someoneWith(model), await someoneWith(substitute)] as const;
  for (const [i, person] of people.entries()) {
    for (const stream of [false, true]) {
      const answer = await ask(key, { ...say(person), stream });
      expect(answer.model).toBe([model, substitute][i]);
    }
  }
  expect((await start()).status, "one test at a time").toBe(409);

  await expectOk(await end());
  expect((await end()).status).toBe(404);
  const response = await chat(key, say(people[1]));
  const trace = await findTrace(key, response.headers.get("x-request-id") ?? "");
  expect(trace).toMatchObject({ model, ab_test: null });
  expect(id).toMatch(/^[\da-f-]{36}$/);
});

test("the numbers belong to the model, and a stand-in is counted apart", async () => {
  const { key, name, model, read, say, someoneWith } = await setUp();
  const person = await someoneWith(model);
  const response = await chat(key, say(person), chaos(name));
  await expectOk(response);
  const trace = await findTrace(key, response.headers.get("x-request-id") ?? "");
  expect(trace).toMatchObject({ ab_option: "a", cache: "skip" });
  expect(trace.model).not.toBe(model);

  await vi.waitFor(
    async () => {
      const [a] = await read();
      expect(a).toMatchObject({ option: "a", model, percent: 50, fell_back: 1, failed: 0 });
      expect(a?.answered).toBeGreaterThan(0);
      expect(a?.requests).toBe((a?.answered ?? 0) + 1);
      expect(a?.p50_ms).toBeGreaterThan(0);
      expect(a?.cost_inr_per_answer).toBeGreaterThan(0);
    },
    { timeout: 5000, interval: 200 },
  );
});
