import { expect, test, vi } from "vitest";
import { chaos, chat, codeWord, createTeam, findTrace, http, type Params, user } from "./client.ts";
import { bothWays, findUsualProvider } from "./scenarios.ts";

type Trace = Awaited<ReturnType<typeof findTrace>>;

/** Sends a request to its end, and returns its trace. */
async function traceOf(key: string, params: Params | string, headers = {}): Promise<Trace> {
  const response = await chat(key, params, headers);
  await response.text();
  return findTrace(key, response.headers.get("x-request-id") ?? "");
}

const lookUpUsage = (key: string) =>
  http("/api/usage", { headers: { authorization: `Bearer ${key}` } });

const usageOf = async (key: string) => (await lookUpUsage(key)).json();

const sum = (numbers: number[]) => numbers.reduce((total, number) => total + number, 0);

/** Waits a little, because spend is added up after the reply. */
async function expectUsage(key: string, traces: Trace[]) {
  const cost = sum(traces.map(({ cost_inr }) => cost_inr));
  const tokens = sum(traces.map((trace) => trace.prompt_tokens + trace.completion_tokens));
  expect(cost).toBeGreaterThan(0);
  await vi.waitFor(
    async () => {
      const usage = await usageOf(key);
      expect(usage.spent_inr).toBeCloseTo(cost, 6);
      // An attempt that failed can have used some too, and a trace shows only those of the answer.
      expect(usage.tokens).toBeGreaterThanOrEqual(tokens);
    },
    { timeout: 5000, interval: 100 },
  );
}

test("a team's usage is the sum of what its requests cost", async () => {
  const key = await createTeam();
  const traces: Trace[] = [];
  for (const { stream } of bothWays) {
    // Another word each time, because a saved answer costs nothing.
    const trace = await traceOf(key, { messages: [user(`Say ${codeWord()}`)], stream });
    expect(trace.cost_inr).toBeGreaterThan(0);
    expect(trace.attempts.at(-1)).toMatchObject({ error: null, cost_estimated: false });
    const costs = trace.attempts.map((attempt: { cost_inr: number }) => attempt.cost_inr);
    expect(sum(costs)).toBeCloseTo(trace.cost_inr, 6);
    traces.push(trace);
  }

  await expectUsage(key, traces);
});

test("a stream that its caller leaves is paid for as well, by an estimate", async () => {
  const key = await createTeam();
  // Long enough to be still running when the news that we left arrives there.
  const words = "one two three four five six ".repeat(100);
  const response = await chat(key, {
    messages: [user(`Repeat these words and nothing else: ${words}`)],
    max_completion_tokens: 1000,
    stream: true,
  });
  const reader = response.body?.getReader();
  await reader?.read();
  await reader?.cancel();
  const trace = await findTrace(key, response.headers.get("x-request-id") ?? "");

  expect(trace.status).toBe(499);
  expect(trace.attempts.at(-1)).toMatchObject({ cost_estimated: true });
  await expectUsage(key, [trace]);
});

test("a provider that never took the request costs nothing", async () => {
  const { name } = await findUsualProvider(await createTeam());
  const key = await createTeam();
  const trace = await traceOf(key, "Say hello", chaos(name));

  expect(trace.attempts[0]).toMatchObject({ provider: name, cost_inr: 0, cost_estimated: false });
  expect(trace.attempts.at(-1).cost_inr).toBeGreaterThan(0);
  await expectUsage(key, [trace]);
});

test("a request over a limit costs nothing", async () => {
  const key = await createTeam({ rpm: 1 });
  const answered = await traceOf(key, "Say hello");
  const refused = await traceOf(key, "Say hello");

  expect(refused).toMatchObject({ status: 429, cost_inr: null, attempts: [] });
  await expectUsage(key, [answered]);
});

test("a team sees its own usage and budget, and nobody else's", async () => {
  const [busy, quiet] = [await createTeam({ budget_inr: 2.5 }), await createTeam()];
  await expectUsage(busy, [await traceOf(busy, "Say hello")]);

  expect(await usageOf(busy)).toMatchObject({ budget_inr: 2.5, budget_tokens: null });
  const { since, cache: _, ...rest } = await usageOf(quiet);
  expect(rest).toEqual({ spent_inr: 0, budget_inr: null, tokens: 0, budget_tokens: null });
  // Since the beginning of a month.
  const days = (Date.now() - Date.parse(since)) / (24 * 60 * 60 * 1000);
  expect(days).toBeGreaterThanOrEqual(0);
  expect(days).toBeLessThan(31);
  expect((await lookUpUsage("not-a-key")).status).toBe(401);
  expect((await http("/api/usage")).status).toBe(401);
});
