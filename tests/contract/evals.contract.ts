import { randomUUID } from "node:crypto";
import { expect, test, vi } from "vitest";
import {
  ask,
  chaos,
  codeWord,
  createTeam,
  expectOk,
  findTrace,
  http,
  listProviders,
  post,
  user,
} from "./client.ts";

type Result = Record<
  "version" | "judged" | "passed" | "errors" | "accuracy" | "cost_inr",
  number
> & {
  model: string;
  p50_ms: number | null;
};
type Run = {
  finished_at: string | null;
  results: Result[];
  answers: { case: string; version: number; model: string; request_id: string; error: string }[];
};

async function setUp() {
  const key = await createTeam();
  const headers = { authorization: `Bearer ${key}` };
  const send = async (path: string, body: object) => {
    const response = await post(path, body, headers);
    await expectOk(response);
    return response.json();
  };
  const read = async (path: string) => (await http(path, { headers })).json();
  /** Waits until a run is over, and until the traces of its last requests have arrived. */
  const finish = (id: string) =>
    vi.waitFor(
      async () => {
        const run: Run = await read(`/api/evals/${id}`);
        expect(run.finished_at, "a short run ends within a minute").not.toBeNull();
        for (const { judged, p50_ms } of run.results) if (judged > 0) expect(p50_ms).not.toBeNull();
        return run;
      },
      { timeout: 60_000, interval: 500 },
    );
  return { key, headers, send, read, finish };
}

/** The names of two models: the one that answers first, and the one that takes over. */
async function twoModels(key: string) {
  const { model: first } = await ask(key, "Say hello");
  for (const provider of await listProviders()) {
    const { model } = await ask(key, "Say hello", chaos(provider));
    if (model !== first) return [first, model];
  }
  throw new Error("Only one model answers here");
}

test("compares two versions of a prompt on two models, and the winner goes live", async () => {
  const { key, headers, send, finish } = await setUp();
  const models = await twoModels(key);
  const [right, wrong] = [codeWord(), codeWord()];
  const say = (word: string) =>
    `Answer every message with the following word and nothing else: ${word}`;
  await send("/api/prompts/greeter/versions", { text: say(wrong) });
  await send("/api/prompts/greeter/versions", { text: say(right) });
  await send("/api/prompts/greeter/promotions", { version: 1, by: "Asha" });
  const cases = ["Hello", "Good evening"].map((text) => ({
    ...{ name: text, messages: [user(text)], accept: [{ text: right }] },
  }));
  await send("/api/datasets/greetings/versions", {
    cases,
    request: { max_completion_tokens: 200 },
  });

  const { id, answers } = await send("/api/evals", {
    ...{ dataset: "greetings", prompt: "greeter", versions: [1, 2], models },
  });
  expect(answers).toBe(8);
  const run = await finish(id);

  expect(run.results.map(({ version, model }) => [version, model])).toEqual([
    [1, models[0]],
    [1, models[1]],
    [2, models[0]],
    [2, models[1]],
  ]);
  for (const result of run.results) {
    expect(result, JSON.stringify(run.answers)).toMatchObject({ judged: 2, errors: 0 });
    expect(result.accuracy, JSON.stringify(run.answers)).toBe(result.version === 2 ? 1 : 0);
    expect(result.cost_inr).toBeGreaterThan(0);
  }

  // The proof that the marks belong to the model and version they are filed under.
  for (const answer of run.answers) {
    const trace = await findTrace(key, answer.request_id);
    expect(trace).toMatchObject({
      ...{ model: answer.model, prompt: "greeter", prompt_version: answer.version },
      ...{ cache: "skip", session: id },
    });
    expect(trace.attempts).toHaveLength(1);
  }

  await send("/api/prompts/greeter/promotions", { version: 2, by: "Asha" });
  const { text } = await ask(
    key,
    { messages: [user("Hello")], prompt: { name: "greeter" } },
    headers,
  );
  expect(text.toLowerCase()).toContain(right);
});

test("a model that we don't have is an error, and gets no marks of another", async () => {
  const { send, finish } = await setUp();
  await send("/api/prompts/p/versions", { text: "Be brief" });
  const accept = [{ text: "" }];
  await send("/api/datasets/d/versions", {
    cases: [{ name: "one", messages: [user("Hello")], accept }],
  });
  const { id } = await send("/api/evals", {
    ...{ dataset: "d", prompt: "p", versions: [1], models: ["no-such-model"] },
  });
  const run = await finish(id);

  expect(run.results).toMatchObject([{ judged: 0, errors: 1, accuracy: null }]);
  expect(run.answers[0]?.error).toContain("answered instead");
});

test("nobody can read another team's run", async () => {
  const { read } = await setUp();
  expect(await read(`/api/evals/${randomUUID()}`)).toMatchObject({ statusCode: 404 });
  expect((await http("/api/evals")).status).toBe(401);
});
