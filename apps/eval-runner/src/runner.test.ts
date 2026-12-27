import { randomUUID } from "node:crypto";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { json } from "node:stream/consumers";
import {
  claimEvalRun,
  createTeam,
  findTeam,
  listEvalResults,
  saveDatasetVersion,
  savePromptVersion,
  startEvalRun,
} from "@tomato/db";
import { createTestDatabase } from "@tomato/db/testing";
import type { Dataset } from "@tomato/shared/dataset";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { startEvalRunner } from "./runner.ts";

type Sent = { model: string; messages: { content: string }[]; prompt: { version: number } };
type Reply = { status?: number; headers?: Record<string, string>; body?: unknown };

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let asked: { headers: IncomingHttpHeaders; body: Sent }[] = [];
/** What Tomato answers. A test can replace it. */
let answer: (body: Sent) => Reply | Promise<Reply>;
const runners: ReturnType<typeof startEvalRunner>[] = [];

const says = (body: Sent, content: string) => ({
  body: { model: body.model, choices: [{ message: { content } }] },
});

const tomato = createServer(async (request, response) => {
  const body = (await json(request)) as Sent;
  asked.push({ headers: request.headers, body });
  const { status = 200, headers, body: reply } = await answer(body);
  response.writeHead(status, { "x-request-id": randomUUID(), ...headers });
  response.end(typeof reply === "string" ? reply : JSON.stringify(reply));
});

beforeAll(async () => {
  database = await createTestDatabase();
  await new Promise<void>((ready) => tomato.listen(0, "127.0.0.1", ready));
});
beforeEach(() => {
  asked = [];
  answer = (body) => says(body, `Yes: ${body.messages[0]?.content}`);
});
afterEach(async () => {
  await Promise.all(runners.splice(0).map((runner) => runner.close()));
  await database.db.$client.query("UPDATE eval_runs SET finished_at = now()");
  vi.restoreAllMocks();
});
afterAll(async () => {
  tomato.close();
  tomato.closeAllConnections();
  await database.drop();
});

function start() {
  const { port } = tomato.address() as AddressInfo;
  const runner = startEvalRunner({ db: database.db, url: `http://127.0.0.1:${port}`, pause: 20 });
  runners.push(runner);
  return runner;
}

type Wanted = { cases?: number; versions?: number[]; models?: string[]; content?: object };

/** A run that waits for a runner. Its cases are called 0, 1, 2 and so on, and ask just that. */
async function setUp({ cases = 1, versions = [1], models = ["a"], content }: Wanted = {}) {
  const { db } = database;
  const team = await findTeam(db, await createTeam(db, {}));
  if (!team) throw new Error("There is no team");
  const teamId = team.id;
  const all = Array.from({ length: cases }, (_, place) => ({
    ...{ name: String(place), variables: {}, accept: [{ text: `yes: ${place}` }] },
    messages: [{ role: "user", content: String(place) }],
  }));
  await saveDatasetVersion(db, {
    ...{ teamId, name: "questions" },
    content: { request: {}, variables: {}, cases: all, ...content } as Dataset,
  });
  for (const version of versions)
    await savePromptVersion(db, { teamId, name: "p", text: `${version}` });
  const { id } = await startEvalRun(db, {
    ...{ teamId, dataset: "questions", datasetVersion: 1, prompt: "p" },
    ...{ promptVersions: versions, models },
  });
  return { id, teamId, results: () => listEvalResults(db, id) };
}

async function finished(id: string) {
  await vi.waitFor(
    async () => {
      const { rows } = await database.db.$client.query(
        "SELECT finished_at FROM eval_runs WHERE id = $1",
        [id],
      );
      expect(rows[0].finished_at).not.toBeNull();
    },
    { timeout: 15_000, interval: 20 },
  );
}

async function countKeys(teamId: string) {
  const { rows } = await database.db.$client.query(
    "SELECT count(*)::int AS keys FROM api_keys WHERE team_id = $1",
    [teamId],
  );
  return rows[0].keys as number;
}

test("asks each case with each version and model, once, without cache or stand-in", async () => {
  const { id, results } = await setUp({ cases: 5, versions: [1, 2], models: ["a", "b"] });
  start();
  await finished(id);

  const wanted = ["0", "1", "2", "3", "4"].flatMap((name) =>
    [1, 2].flatMap((version) => ["a", "b"].map((model) => [name, version, model].join())),
  );
  const sent = asked.map(({ body: { messages, prompt, model } }) =>
    [messages[0]?.content, prompt.version, model].join(),
  );
  expect(sent.sort()).toEqual(wanted.sort());
  for (const { headers } of asked) {
    expect(headers).toMatchObject({
      "x-tomato-cache": "skip",
      "x-tomato-fallback": "off",
      "x-tomato-session": id,
    });
  }
  expect((await results()).map(({ passed }) => passed)).toEqual(Array(20).fill(true));
});

test("sends what the dataset says, and a case has the last word on a variable", async () => {
  const { id } = await setUp({
    content: {
      request: { temperature: 0, max_completion_tokens: 7 },
      variables: { shop: "Tomato", city: "Pune" },
      cases: [
        {
          ...{ name: "0", variables: { city: "Goa" }, accept: [{ text: "" }] },
          messages: [{ role: "user", content: "Hi" }],
        },
      ],
    },
  });
  start();
  await finished(id);

  expect(asked[0]?.body).toEqual({
    ...{ temperature: 0, max_completion_tokens: 7, model: "a" },
    messages: [{ role: "user", content: "Hi" }],
    prompt: { name: "p", version: 1, variables: { shop: "Tomato", city: "Goa" } },
  });
});

test("asks as the team, with a key that is gone afterwards", async () => {
  const { id, teamId } = await setUp();
  let team: string | undefined;
  answer = async (body) => {
    const key = asked[0]?.headers.authorization?.replace("Bearer ", "") ?? "";
    team = (await findTeam(database.db, key))?.id;
    return says(body, "yes: 0");
  };
  start();
  await finished(id);

  expect(team).toBe(teamId);
  expect(await countKeys(teamId)).toBe(1);
});

test("a wrong answer is kept, without personal data", async () => {
  const { id, results } = await setUp();
  answer = (body) => says(body, "Call 98765 43210\0");
  start();
  await finished(id);

  expect(await results()).toMatchObject([{ passed: false, output: "Call [PHONE]", error: null }]);
});

test("keeps the tools that a model called, even with broken arguments", async () => {
  const { id, results } = await setUp();
  const calls = [
    { function: { name: "refund", arguments: '{"id":"TOM-1"}' } },
    { function: { name: "list", arguments: "" } },
    { function: { name: "broken", arguments: '{"id":' } },
  ];
  answer = (body) => ({
    body: { model: body.model, choices: [{ message: { content: null, tool_calls: calls } }] },
  });
  start();
  await finished(id);

  const [result] = await results();
  expect(result?.output).toBe('refund({"id":"TOM-1"})\nlist({})\nbroken("{\\"id\\":")');
  expect(result?.passed).toBe(false);
});

test.each<[string, (body: Sent) => Reply, string]>([
  [
    "is refused",
    () => ({ status: 400, body: { error: { code: "missing_variable" } } }),
    "400 missing_variable",
  ],
  [
    "is over the team's limit",
    () => ({
      ...{ status: 429, headers: { "x-should-retry": "false" } },
      body: { error: { code: "insufficient_quota" } },
    }),
    "429 insufficient_quota",
  ],
  [
    "is answered by another model",
    () => says({ model: "b" } as Sent, "yes: 1"),
    "b answered instead",
  ],
  ["gets something unreadable", () => ({ body: "<html>" }), "a reply that we can't read"],
])("a case that %s is an error, asked once, and the others go on", async (_name, reply, error) => {
  const { id, results } = await setUp({ cases: 3 });
  answer = (body) =>
    body.messages[0]?.content === "1"
      ? reply(body)
      : says(body, `yes: ${body.messages[0]?.content}`);
  start();
  await finished(id);

  expect(await results()).toMatchObject([
    { passed: true, error: null },
    { passed: null, output: null, error },
    { passed: true, error: null },
  ]);
  expect(asked).toHaveLength(3);
});

test("asks again after a failure that may pass", async () => {
  const { id, results } = await setUp();
  answer = (body) => (asked.length === 1 ? { status: 503 } : says(body, "yes: 0"));
  start();
  await finished(id);

  expect(asked).toHaveLength(2);
  expect(await results()).toMatchObject([{ passed: true, error: null }]);
});

test("goes on after a restart, without asking anything twice that was answered", async () => {
  const { id, teamId, results } = await setUp({ cases: 12 });
  let hold = true;
  answer = async (body) => {
    // Four at a time, so the second four are on their way when the runner stops.
    if (hold && asked.length > 4) await new Promise(() => {});
    return says(body, `yes: ${body.messages[0]?.content}`);
  };
  const first = start();
  await vi.waitFor(async () => {
    expect(await results()).toHaveLength(4);
    expect(asked).toHaveLength(8);
  });
  const answered = (await results()).map(({ caseName }) => caseName);
  await first.close();
  expect(await countKeys(teamId)).toBe(1);

  hold = false;
  asked = [];
  start();
  await finished(id);

  expect(await results()).toHaveLength(12);
  expect(asked).toHaveLength(8);
  for (const { body } of asked) expect(answered).not.toContain(body.messages[0]?.content);
});

test("takes over a run whose runner died, but not one that is being worked on", async () => {
  const { id } = await setUp();
  expect((await claimEvalRun(database.db))?.id).toBe(id);
  expect(await claimEvalRun(database.db)).toBeUndefined();
  start();
  await new Promise((done) => setTimeout(done, 200));
  expect(asked).toHaveLength(0);

  // As if a minute had passed without a word from the other one.
  await database.db.$client.query("UPDATE eval_runs SET claimed_until = now() WHERE id = $1", [id]);
  await finished(id);
  expect(asked).toHaveLength(1);
});

test("a short run doesn't wait for a long one, and two runners don't share a run", async () => {
  const long = await setUp({ cases: 1 });
  answer = (body) =>
    body.messages[0]?.content === "0" ? new Promise(() => {}) : says(body, "yes");
  start();
  start();
  await vi.waitFor(() => expect(asked).toHaveLength(1));
  const content = {
    cases: [
      {
        ...{ name: "x", variables: {}, accept: [{ text: "yes" }] },
        messages: [{ role: "user", content: "x" }],
      },
    ],
  };
  const short = await setUp({ content });
  await finished(short.id);

  expect(asked).toHaveLength(2);
  expect(await long.results()).toEqual([]);
});

test("survives a Postgres that is away for a moment", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const { id, results } = await setUp();
  const { $client } = database.db;
  await $client.query("ALTER TABLE eval_results RENAME TO gone");
  start();
  await vi.waitFor(() => expect(log).toHaveBeenCalled());
  await $client.query("ALTER TABLE gone RENAME TO eval_results");
  await $client.query("UPDATE eval_runs SET claimed_until = now() WHERE id = $1", [id]);
  await finished(id);

  expect(await results()).toMatchObject([{ passed: true }]);
});
