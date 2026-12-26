import { setTimeout as sleep } from "node:timers/promises";
import { expect, test } from "vitest";
import { chaos, chat, codeWord, createTeam, findTrace, user } from "./client.ts";
import { answerQuestion, findUsualProvider, firstChoice, providers } from "./scenarios.ts";

test("a provider that keeps failing is left out, then tested, and then used again", async () => {
  const { name } = await findUsualProvider(await createTeam());
  const key = await createTeam();
  /** What the trace of a new request says about that provider. */
  const attempt = async () => {
    // Another word each time, because a saved answer would need no provider.
    const response = await chat(key, { messages: [user(`Say ${codeWord()}`)] });
    expect(response.status).toBe(200);
    const trace = await findTrace(key, response.headers.get("x-request-id") ?? "");
    expect(trace.attempts[0].provider).toBe(name);
    return trace.attempts[0];
  };
  for (let i = 0; i < 5; i++) await answerQuestion(key, false, chaos(name));

  expect(await attempt()).toMatchObject({ error: "its circuit breaker is open", duration_ms: 0 });
  await sleep(10_000);
  expect(await attempt()).toMatchObject({ error: "its circuit breaker is open" });
  await sleep(8000);
  expect(await attempt()).toMatchObject({ reason: "half-open", error: null });
  expect(await attempt()).toMatchObject({ reason: firstChoice.reason, error: null });
});

test("ten failures of each provider in a row never fail a request", async () => {
  // By the last provider, the breakers of all the others may be open.
  const key = await createTeam();
  for (const name of await providers()) {
    for (let i = 0; i < 10; i++) await answerQuestion(key, false, chaos(name));
  }
  await answerQuestion(key, false);
});

test("one team's chaos doesn't change another team's provider", async () => {
  const [noisy, quiet] = [await createTeam(), await createTeam()];
  const { name, model } = await findUsualProvider(quiet);
  for (let i = 0; i < 10; i++) await answerQuestion(noisy, false, chaos(name));

  expect((await answerQuestion(quiet, false)).model).toBe(model);
});
