import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { type AddressInfo, connect as openSocket } from "node:net";
import { json, text } from "node:stream/consumers";
import { setTimeout as sleep } from "node:timers/promises";
import {
  connect,
  createTeam,
  type Database,
  endAbTest,
  findTeam,
  promotePrompt,
  savePromptVersion,
  startAbTest,
} from "@tomato/db";
import { createTestDatabase } from "@tomato/db/testing";
import { redactAll } from "@tomato/guardrails/redact";
import { createMockProvider } from "@tomato/mock-provider";
import type { Trace } from "@tomato/shared/trace-queue";
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import type { Cache } from "./cache.ts";
import { ApiError } from "./errors.ts";
import type { Cost, Limits } from "./limits.ts";
import { createGateway } from "./server.ts";

// The real one, except where a test makes it fail.
vi.mock("@tomato/guardrails/redact", async (importOriginal) => {
  const real = await importOriginal<typeof import("@tomato/guardrails/redact")>();
  return { ...real, redactAll: vi.fn(real.redactAll) };
});

const providerKey = "the-key-that-only-we-know";
const bothWays = [
  { way: "in one piece", stream: false },
  { way: "streamed", stream: true },
];

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let key: string;
/** The usual gateway, in front of the fake LLM. */
let url: string;
/** What every gateway here put in the queue. */
const traces: Trace[] = [];
const queue = { add: (trace: Trace) => void traces.push(trace) };
/** Always closed. Most tests here have only one provider, which fails on purpose. */
const breakers = { choose: async () => ({ place: 0, halfOpen: false }), report: () => {} };
/** What requests cost, by their ID. A request that is settled twice is here twice. */
const bills: { id: string; costs: Cost[] }[] = [];
/** Lets everyone in. The limits themselves have their own tests. */
const noLimits: Pick<Limits, "admit"> = {
  admit: async (id) => async (costs) => void bills.push({ id, costs }),
};
/** Never finds an answer, so that every request reaches its provider. */
const noCache: Pick<Cache, "find"> = {
  find: async () => ({
    ...{ how: "miss" as const, saved: undefined, save() {} },
    async *saveAtEnd(_model, chunks) {
      yield* chunks;
    },
  }),
};
const cleanUps: (() => unknown)[] = [];

beforeAll(async () => {
  database = await createTestDatabase();
  key = await createTeam(database.db, {});
  url = await startGateway(await startProvider(createMockProvider(providerKey)));
});

afterAll(async () => {
  for (const cleanUp of cleanUps.reverse()) await cleanUp();
  await database.drop();
});

afterEach(() => vi.restoreAllMocks());

async function startProvider(server: Server) {
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  cleanUps.push(() => {
    server.close();
    server.closeAllConnections();
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
}

/** A provider that does exactly what a test says. */
function scriptedProvider(
  script: (response: ServerResponse, request: IncomingMessage) => unknown,
): Promise<string> {
  return startProvider(createServer((request, response) => void script(response, request)));
}

/** Not a low port such as 1, because fetch refuses those without trying. */
async function closedAddress() {
  const server = createServer();
  const address = await startProvider(server);
  server.close();
  return address;
}

type Options = {
  db?: Database;
  timeLimit?: number;
  logger?: boolean;
  limits?: Pick<Limits, "admit">;
  noticeMs?: number;
};

const fake = (url: string, model = "fake-1") => ({
  ...{ name: "fake", url, apiKey: providerKey, model },
  ...{ format: "openai" as const, price: { input: 1, output: 1 }, quality: 1 },
});

function createTestGateway(providerUrl: string, { timeLimit = 60_000, ...options }: Options) {
  return createGateway({
    db: database.db,
    providers: [fake(providerUrl)],
    traces: queue,
    breakers,
    limits: noLimits,
    cache: noCache,
    usdToInr: 93,
    timeLimits: { attempt: timeLimit, total: timeLimit },
    ...options,
  });
}

async function startGateway(providerUrl: string, options: Options = {}) {
  const app = createTestGateway(providerUrl, options);
  cleanUps.push(() => app.close());
  return app.listen({ port: 0, host: "127.0.0.1" });
}

type Extra = { fields?: object; headers?: Record<string, string>; signal?: AbortSignal };

function chat(gateway: string, text: string, { fields, headers, signal }: Extra = {}) {
  return fetch(`${gateway}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, ...headers },
    body: JSON.stringify({
      model: "auto",
      messages: [{ role: "user", content: text }],
      ...fields,
    }),
    signal,
  });
}

/** The JSON of every event in a finished stream. */
async function events(response: Response) {
  const text = await response.text();
  return text
    .split("\n\n")
    .filter(Boolean)
    .map((event) => event.replace("data: ", ""))
    .map((data) => (data === "[DONE]" ? data : JSON.parse(data)));
}

const anyAmounts = {
  inputTokens: expect.any(Number),
  outputTokens: expect.any(Number),
  costMicroInr: expect.any(Number),
};

const chunk = (delta: object, finish_reason: string | null = null) =>
  `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\n\n`;

const counts = { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 };

/** A provider's whole answer, for scripts. */
const says =
  (content: string, finish_reason = "stop", more: object = {}) =>
  (response: ServerResponse) => {
    response.write(chunk({ role: "assistant", content, ...more }, finish_reason));
    response.end(`data: ${JSON.stringify({ choices: [], usage: counts })}\n\n`);
  };
const fails = (response: ServerResponse) => void response.writeHead(429).end();

type Sent = { messages: { role: string; content: string }[] } & Record<string, unknown>;

/** Providers in line, that answer their requests one after another as told. */
async function setUpLine(
  scripts: Record<string, ((response: ServerResponse) => unknown)[]>,
  apiKey = key,
  cache = noCache,
) {
  const calls: string[] = [];
  const sent: Sent[] = [];
  const holds: Parameters<Limits["admit"]>[2][] = [];
  const settled: Cost[][] = [];
  const lined = Object.entries(scripts).map(async ([name, answers]) => {
    const address = await scriptedProvider(async (response, request) => {
      calls.push(name);
      sent.push((await json(request)) as Sent);
      const answer = answers[calls.filter((call) => call === name).length - 1];
      if (!answer) throw new Error(`Nobody expected this request to ${name}`);
      await answer(response);
    });
    return { ...fake(address, `${name}-1`), name };
  });
  const app = createGateway({
    ...{ db: database.db, traces: queue, breakers, cache, usdToInr: 93 },
    providers: await Promise.all(lined),
    limits: {
      async admit(_id, _team, hold) {
        holds.push(hold);
        return async (costs) => void settled.push(costs);
      },
    },
  });
  cleanUps.push(() => app.close());
  const gateway = await app.listen({ port: 0, host: "127.0.0.1" });
  const send = (extra: Extra = {}, text = "Who should win?") =>
    chat(gateway, text, {
      ...extra,
      headers: { authorization: `Bearer ${apiKey}`, ...extra.headers },
    });
  /** Sends a request to its end, and returns everything there is to know about it. */
  const run = async (extra: Extra = {}) => {
    const response = await send(extra);
    const body = await response.text();
    const id = response.headers.get("x-request-id");
    const trace = await vi.waitFor(() => {
      const found = traces.find((trace) => trace.id === id);
      if (!found) throw new Error("No trace yet");
      return found;
    });
    return { response, body, trace };
  };
  return { calls, sent, holds, settled, send, run };
}

describe("the reply", () => {
  test.each(["auto", "banana", "some-vendor/Model-9:latest"])(
    "names the model that answered, not %j",
    async (model) => {
      const whole = await (await chat(url, "hello", { fields: { model } })).json();
      const pieces = await events(await chat(url, "hello", { fields: { model, stream: true } }));

      expect(whole.model).toBe("fake-1");
      expect(pieces.at(-1)).toBe("[DONE]");
      for (const piece of pieces.slice(0, -1)) expect(piece.model).toBe("fake-1");
    },
  );

  test.each(bothWays)("carries an ID that finds the request in our log, $way", async (fields) => {
    const response = await chat(url, "hello", { fields });
    const requestId = response.headers.get("x-request-id");
    const body = fields.stream ? (await events(response))[0] : await response.json();

    expect(requestId).toMatch(/^[\w-]{36}$/);
    expect(body.id).toBe(`chatcmpl-${requestId}`);
  });

  test("leaves out what only one provider sends", async () => {
    const provider = await scriptedProvider((response) =>
      response.end(
        `data: ${JSON.stringify({
          id: "theirs",
          system_fingerprint: "fp_1",
          choices: [
            { index: 0, delta: { role: "assistant", content: "hi" }, finish_reason: "stop" },
          ],
          usage: {
            prompt_tokens: 3,
            completion_tokens: 1,
            total_tokens: 4,
            prompt_tokens_details: { cached_tokens: 2 },
          },
        })}\n\n`,
      ),
    );
    const body = await (await chat(await startGateway(provider), "hello")).json();

    expect(body).toEqual({
      id: expect.stringMatching(/^chatcmpl-/),
      object: "chat.completion",
      created: expect.any(Number),
      model: "fake-1",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: "hi", refusal: null },
          finish_reason: "stop",
        },
      ],
      // Except for the token counts, because their details decide the price.
      usage: {
        prompt_tokens: 3,
        completion_tokens: 1,
        total_tokens: 4,
        prompt_tokens_details: { cached_tokens: 2 },
      },
    });
  });
});

test("a model asked for by name answers itself, and any other name gets the first provider", async () => {
  const server = await startProvider(createMockProvider(providerKey));
  const app = createGateway({
    db: database.db,
    traces: queue,
    breakers,
    limits: noLimits,
    cache: noCache,
    usdToInr: 93,
    providers: [fake(server, "first"), fake(server, "second")],
  });
  cleanUps.push(() => app.close());
  const gateway = await app.listen({ port: 0, host: "127.0.0.1" });
  const answeredBy = async (model: string) =>
    (await (await chat(gateway, "hello", { fields: { model } })).json()).model;

  expect(await answeredBy("second")).toBe("second");
  expect(await answeredBy("first")).toBe("first");
  expect(await answeredBy("auto")).toBe("first");
});

describe("what the provider receives", () => {
  test("our key and our model, never the caller's", async () => {
    let received:
      | { headers: IncomingMessage["headers"]; body: Record<string, unknown> }
      | undefined;
    const provider = await scriptedProvider(async (response, request) => {
      received = {
        headers: request.headers,
        body: (await json(request)) as Record<string, unknown>,
      };
      response.writeHead(500).end();
    });
    await chat(await startGateway(provider), "hello", {
      fields: { model: "gpt-4", unknown_field: 1 },
      headers: { "x-anything": "from the caller" },
    });

    expect(received?.body).toEqual({
      model: "fake-1",
      messages: [{ role: "user", content: "hello" }],
      reasoning_effort: "none",
      // Although the caller wants the answer in one piece.
      stream: true,
      stream_options: { include_usage: true },
    });
    expect(received?.headers.authorization).toBe(`Bearer ${providerKey}`);
    expect(JSON.stringify(received)).not.toContain(key);
    expect(JSON.stringify(received)).not.toContain("from the caller");
  });

  test.each([undefined, null, { include_usage: false }, { include_usage: true }])(
    "always a request for token counts, passed on only if the caller wants them: %j",
    async (stream_options) => {
      const counts = { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 };
      let received: unknown;
      const provider = await scriptedProvider(async (response, request) => {
        received = await json(request);
        response.write(chunk({ role: "assistant", content: "hi" }, "stop"));
        response.end(`data: ${JSON.stringify({ choices: [], usage: counts })}\n\n`);
      });
      const fields = { stream: true, stream_options };
      const reply = await events(await chat(await startGateway(provider), "hello", { fields }));

      expect(received).toMatchObject({ stream_options: { include_usage: true } });
      const shown = reply.filter((piece) => piece.usage);
      expect(shown).toEqual(
        stream_options?.include_usage
          ? [expect.objectContaining({ choices: [], usage: counts })]
          : [],
      );
    },
  );

  test("streams one after another over the same connection", async () => {
    // A new connection to a real provider costs several trips across the world.
    const mock = createMockProvider(providerKey);
    const connections = vi.fn();
    mock.on("connection", connections);
    const gateway = await startGateway(await startProvider(mock));

    for (let i = 0; i < 3; i++)
      await events(await chat(gateway, "hi", { fields: { stream: true } }));

    expect(connections).toHaveBeenCalledTimes(1);
  });
});

describe("without a stand-in", () => {
  const headers = { "x-tomato-fallback": "off" };

  test("only the first in line is asked", async () => {
    const { calls, run } = await setUpLine({ a: [fails], b: [] });
    const { response } = await run({ headers });

    expect(response.ok).toBe(false);
    expect(calls).toEqual(["a"]);
  });

  test("the model that was named is the one, wherever its place is", async () => {
    const { calls, run } = await setUpLine({ a: [], b: [says("Hello")] });
    const { response } = await run({ headers, fields: { model: "b-1" } });

    expect(response.status).toBe(200);
    expect(calls).toEqual(["b"]);
  });

  test("any other word changes nothing", async () => {
    const { calls, run } = await setUpLine({ a: [fails], b: [says("Hello")] });
    const { response } = await run({ headers: { "x-tomato-fallback": "on" } });

    expect(response.status).toBe(200);
    expect(calls).toEqual(["a", "b"]);
  });
});

describe("an A/B test", () => {
  /** A team that splits its requests between two providers. */
  async function setUpTest(answers = 1, team = {}, cache = noCache) {
    const { db } = database;
    const apiKey = await createTeam(db, team);
    const { id: teamId = "" } = (await findTeam(db, apiKey)) ?? {};
    const models = { modelA: "a-1", modelB: "b-1", percentB: 50 };
    const { id = "" } = (await startAbTest(db, { teamId, route: "default", ...models })) ?? {};
    const all = Array.from({ length: answers }, () => says("Hello"));
    const end = () => endAbTest(db, { teamId, id });
    return { id, end, ...(await setUpLine({ first: all, a: all, b: all }, apiKey, cache)) };
  }
  const asUser = (user: unknown) => ({ fields: { user } });

  test.each(bothWays)("sends a user to the same model each time, $way", async (fields) => {
    const { id, run } = await setUpTest(20);
    const models = new Map<string, Set<string | undefined>>();
    for (const user of ["asha", "ravi", "meena", "john", "fatima", "arjun"]) {
      for (let i = 0; i < 3; i++) {
        const { trace } = await run({ fields: { ...fields, user } });
        expect(trace).toMatchObject({ abTest: id, abOption: trace.model?.[0], route: "default" });
        expect(trace.attempts).toMatchObject([{ reason: "A/B test" }]);
        models.set(user, (models.get(user) ?? new Set()).add(trace.model));
      }
    }
    for (const seen of models.values()) expect(seen.size).toBe(1);
  });

  test("goes by the conversation if the caller names no user, and else by chance", async () => {
    const { run } = await setUpTest(80);
    const session = randomUUID();
    const inSession = { headers: { "x-tomato-session": session } };
    const ofSession = new Set<string | undefined>();
    for (let i = 0; i < 6; i++) ofSession.add((await run(inSession)).trace.model);
    expect(ofSession.size).toBe(1);

    // An empty name is no name. Otherwise all of them would be one person. The same goes for a number.
    for (const user of ["", undefined, 7]) {
      const byChance = new Set<string | undefined>();
      while (byChance.size < 2) byChance.add((await run(asUser(user))).trace.model);
    }
  });

  test("tells nobody who the user is", async () => {
    const { sent, run } = await setUpTest();
    const { trace } = await run(asUser("asha@example.com"));

    expect(JSON.stringify([sent, trace])).not.toContain("asha");
    expect(sent[0]).not.toHaveProperty("user");
  });

  test("shows a stand-in's answer as one", async () => {
    const { id, calls, run } = await setUpTest();
    const { trace: before } = await run(asUser("asha"));
    const own = String(before.model?.[0]);
    const headers = { "x-tomato-chaos": `fail-provider=${own}` };
    const { response, trace } = await run({ ...asUser("asha"), headers });

    expect(response.status).toBe(200);
    expect(calls).toEqual([own, "first"]);
    expect(trace).toMatchObject({ abTest: id, abOption: own, model: "first-1" });
  });

  test("serves no saved answer, which could be from the other model", async () => {
    const find = vi.fn(noCache.find);
    const { run } = await setUpTest(1, {}, { find });
    const { trace } = await run(asUser("asha"));

    expect(find).not.toHaveBeenCalled();
    expect(trace.cache).toBe("skip");
  });

  test("doesn't count what a blocked topic stopped", async () => {
    const { db } = database;
    const apiKey = await createTeam(db, { blockedTopics: ["politics"] });
    const { id: teamId = "" } = (await findTeam(db, apiKey)) ?? {};
    const models = { modelA: "a-1", modelB: "b-1", percentB: 50 };
    await startAbTest(db, { teamId, route: "default", ...models });
    const verdict = says(JSON.stringify({ topic: "politics" }));
    const { run } = await setUpLine({ first: [verdict], a: [], b: [] }, apiKey);
    const { response, trace } = await run();

    expect(response.status).toBe(400);
    expect(trace.abTest).toBeUndefined();
  });

  test("is over with the next request after its end", async () => {
    const { end, run } = await setUpTest();
    await end();
    const { trace } = await run(asUser("asha"));

    expect(trace).toMatchObject({ model: "first-1", attempts: [{ reason: "cheapest" }] });
    expect(trace.abTest).toBeUndefined();
  });
});

describe("personal data", () => {
  /** A gateway, and what its provider received. */
  async function watchProvider() {
    const received: string[] = [];
    const provider = await scriptedProvider(async (response, request) => {
      received.push(await text(request));
      // Also fits the JSON schema below.
      response.write(chunk({ role: "assistant", content: '"[PHONE]"' }));
      response.end(`${chunk({}, "stop")}data: [DONE]\n\n`);
    });
    return { gateway: await startGateway(provider), received };
  }

  const phone = "98765 43210";
  const call = (args: string) => ({
    ...{ id: "call_9876543210", type: "function" },
    function: { name: "find_customer", arguments: args },
  });

  test.each<[string, object]>([
    ["instructions", { messages: [{ role: "system", content: phone }] }],
    [
      "a part of a message",
      { messages: [{ role: "user", content: [{ type: "text", text: phone }] }] },
    ],
    ["an earlier answer", { messages: [{ role: "assistant", content: phone }] }],
    [
      "a tool's arguments, name and ID",
      { messages: [{ role: "assistant", tool_calls: [call(`{"phone":"${phone}"}`)] }] },
    ],
    [
      "a tool's result and its ID",
      {
        messages: [
          { role: "tool", tool_call_id: "call_9876543210", content: `{"phone":9876543210}` },
        ],
      },
    ],
    [
      "a tool's description and schema",
      {
        tools: [
          {
            type: "function",
            function: {
              name: "call_customer",
              description: `Calls ${phone}`,
              parameters: { type: "object", properties: { number: { enum: [phone, 9876543210] } } },
            },
          },
        ],
      },
    ],
    [
      "a JSON schema",
      {
        response_format: {
          type: "json_schema",
          json_schema: { name: "answer", description: phone, schema: { const: phone } },
        },
      },
    ],
    ["a text to stop at", { stop: [phone, "asha@example.com"] }],
    ["the user field", { user: phone, metadata: { customer: phone } }],
    ["the model's name", { model: phone }],
  ])("in %s never reaches the provider", async (_name, fields) => {
    const { gateway, received } = await watchProvider();

    expect((await chat(gateway, "hello", { fields })).status).toBe(200);
    expect(received).toHaveLength(1);
    expect(received[0]).not.toMatch(/98765|43210|asha/);
  });

  test("in a tool's arguments leaves them valid JSON", async () => {
    const { gateway, received } = await watchProvider();
    const messages = [
      { role: "assistant", tool_calls: [call('{"phone":9876543210,"order":"TOM-1042"}')] },
      { role: "tool", tool_call_id: "call_9876543210", content: "Not found" },
    ];
    await chat(gateway, "", { fields: { messages } });

    const [asked, answered] = JSON.parse(received[0] ?? "").messages;
    expect(JSON.parse(asked.tool_calls[0].function.arguments)).toEqual({
      phone: "[PHONE]",
      order: "TOM-1042",
    });
    // The result still belongs to its call.
    expect(answered.tool_call_id).toBe(asked.tool_calls[0].id);
  });

  test("isn't seen in a very high token limit", async () => {
    const { gateway, received } = await watchProvider();
    await chat(gateway, "hello", { fields: { max_tokens: 9876543210 } });

    expect(JSON.parse(received[0] ?? "").max_completion_tokens).toBe(9876543210);
  });

  test("that we fail to look for stops the request", async () => {
    vi.mocked(redactAll).mockImplementationOnce(() => {
      throw new Error("A bug in our code");
    });
    const { gateway, received } = await watchProvider();

    expect((await chat(gateway, phone)).status).toBe(500);
    expect(received).toEqual([]);
  });
});

describe("a prompt from the registry", () => {
  /** A team of its own with these versions of the prompt `chat`, and a provider that is watched. */
  async function setUpPrompt(...texts: string[]) {
    const apiKey = await createTeam(database.db, {});
    const teamId = (await findTeam(database.db, apiKey))?.id ?? "";
    const prompt = { teamId, name: "chat" };
    for (const text of texts) await savePromptVersion(database.db, { ...prompt, text });
    const promote = (version: number) =>
      promotePrompt(database.db, { ...prompt, version, promotedBy: "Asha" });
    if (texts.length > 0) await promote(1);

    const line = await setUpLine({ fake: Array(20).fill(says("hello")) }, apiKey);
    /** Sends a question with this prompt, and returns everything there is to know about it. */
    const ask = async (named: unknown = {}, fields: object = {}) => {
      const prompt = named && typeof named === "object" ? { name: "chat", ...named } : named;
      const { response, body, trace } = await line.run({ fields: { ...fields, prompt } });
      const error = response.ok ? undefined : JSON.parse(body).error;
      return { status: response.status, error, trace, sent: line.sent.at(-1) };
    };
    return { ...line, ask, promote };
  }

  test.each(bothWays)("comes first, before the caller's own messages, $way", async (fields) => {
    const { ask } = await setUpPrompt("You help {{customer_name}}.");
    const messages = [
      { role: "system", content: "Be brief." },
      { role: "user", content: "Hi" },
    ];
    const { status, sent } = await ask(
      { variables: { customer_name: "Asha" } },
      { ...fields, messages },
    );

    expect(status).toBe(200);
    expect(sent?.messages).toEqual([{ role: "system", content: "You help Asha." }, ...messages]);
    expect(sent).not.toHaveProperty("prompt");
  });

  test("changes with the very next request after a promotion, and back again", async () => {
    const { ask, promote } = await setUpPrompt("one", "two");
    const answers = [await ask()];
    for (const version of [2, 1]) {
      await promote(version);
      answers.push(await ask());
    }

    expect(answers.map(({ sent }) => sent?.messages[0]?.content)).toEqual(["one", "two", "one"]);
    expect(answers.map(({ trace }) => [trace.prompt, trace.promptVersion])).toEqual([
      ["chat", 1],
      ["chat", 2],
      ["chat", 1],
    ]);
  });

  test("can be tried in a version that isn't live", async () => {
    const { ask } = await setUpPrompt("one", "two");
    const { sent, trace } = await ask({ version: 2 });

    expect(sent?.messages[0]?.content).toBe("two");
    expect(trace.promptVersion).toBe(2);
    expect((await ask({ version: null, variables: null })).sent?.messages[0]?.content).toBe("one");
  });

  test("takes every simple value as plain text, and ignores what it has no place for", async () => {
    const { ask } = await setUpPrompt("{{a}}|{{ b }}|{{c}}|{{d}}|{{e}}|{{a}}");
    const variables = { a: "{{b}}", b: "$& $1", c: 499.5, d: false, e: "", unused: "secret" };

    expect((await ask({ variables })).sent?.messages[0]?.content).toBe(
      "{{b}}|$& $1|499.5|false||{{b}}",
    );
  });

  test("without a value for each variable is refused, and names them all", async () => {
    const { ask, calls, holds } = await setUpPrompt("{{a}} {{name}} {{constructor}} {{name}}");
    const { status, error, trace } = await ask({ variables: { a: "here", Name: "wrong case" } });

    expect(status).toBe(400);
    expect(error).toMatchObject({
      code: "prompt_variable_missing",
      param: "prompt.variables.name",
      message: expect.stringMatching(/^Version 1 .*"chat".*: name, constructor$/),
    });
    expect(trace).toMatchObject({ prompt: "chat", promptVersion: 1, status: 400 });
    expect([...calls, ...holds]).toEqual([]);
  });

  test("can't be blown up by a value that it repeats", async () => {
    const { ask, calls } = await setUpPrompt("{{a}}".repeat(10_000));
    const { status, error } = await ask({ variables: { a: "x".repeat(50_000) } });

    expect(status).toBe(413);
    expect(error).toMatchObject({ code: "prompt_too_long", param: "prompt.variables" });
    expect(calls).toEqual([]);
  });

  test("that isn't there is a mistake, and never just left out", async () => {
    const { ask, calls } = await setUpPrompt("one", "two");
    const nobody = await setUpPrompt();

    for (const [answer, param, message] of [
      [await ask({ name: "chats" }), "prompt.name", 'no prompt "chats" with a live version'],
      [await ask({ version: 3 }), "prompt.version", 'no prompt "chat" with a version 3'],
      // The other team's.
      [await nobody.ask(), "prompt.name", 'no prompt "chat"'],
      [await nobody.ask({ version: 1 }), "prompt.version", 'no prompt "chat"'],
    ] as const) {
      expect(answer.status).toBe(400);
      expect(answer.error).toMatchObject({
        ...{ code: "prompt_not_found", param, message: expect.stringContaining(message) },
      });
      expect(answer.trace).not.toHaveProperty("prompt");
    }
    expect([...calls, ...nobody.calls]).toEqual([]);
  });

  test.each([
    ["a text", "You are helpful"],
    ["a list", ["chat"]],
    ["an empty name", { name: "" }],
    // Postgres can't take this one, so it would end as our mistake.
    ["a name with a null character", { name: "a\0b" }],
    ["a name that is too long", { name: "x".repeat(51) }],
    ["version 0", { version: 0 }],
    ["half a version", { version: 1.5 }],
    ["a version that no number in Postgres can hold", { version: 3_000_000_000 }],
    ["a version as a text", { version: "1" }],
    ["variables in a list", { variables: ["Asha"] }],
    ["a variable that is null", { variables: { a: null } }],
    ["a variable that is an object", { variables: { a: { b: 1 } } }],
  ])("isn't named by %s", async (_name, named) => {
    const { ask, calls } = await setUpPrompt("{{a}}");
    const { status, error } = await ask(named);

    expect(status).toBe(400);
    expect(error.param).toMatch(/^prompt/);
    expect(calls).toEqual([]);
  });

  test("isn't looked for if the field is null", async () => {
    const { ask } = await setUpPrompt("one");
    const { status, sent, trace } = await ask(null);

    expect(status).toBe(200);
    expect(sent?.messages).toHaveLength(1);
    expect(trace).not.toHaveProperty("prompt");
  });

  test("never carries personal data, also when only the whole text shows it", async () => {
    const { ask } = await setUpPrompt("Call {{whole}}, or +91 98765 {{rest}}, not {{number}}.");
    const { sent } = await ask({
      variables: { whole: "asha@example.com", rest: "43210", number: 9123456780 },
    });

    expect(sent?.messages[0]?.content).toBe("Call [EMAIL], or [PHONE], not [PHONE].");
  });

  test("counts in what is set aside for the request", async () => {
    const { ask, holds } = await setUpPrompt("word ".repeat(8000));
    await ask(null, { max_tokens: 1 });
    await ask({}, { max_tokens: 1 });

    expect((holds[1]?.own.tokens ?? 0) - (holds[0]?.own.tokens ?? 0)).toBeGreaterThan(8000);
  });

  test("that we can't read ends the request, instead of answering without it", async () => {
    const { ask, calls } = await setUpPrompt("one");
    vi.spyOn(console, "error").mockImplementation(() => {});
    await database.db.$client.query("ALTER TABLE prompt_versions RENAME TO away");
    const { status, error } = await ask().finally(() =>
      database.db.$client.query("ALTER TABLE away RENAME TO prompt_versions"),
    );

    expect(status).toBe(503);
    expect(JSON.stringify(error)).not.toMatch(/select|relation|prompt_versions/i);
    expect(calls).toEqual([]);
  });
});

describe("blocked topics", () => {
  const question = "Who should win?";
  let strict: string;

  beforeAll(async () => {
    strict = await createTeam(database.db, { blockedTopics: ["politics", "medical advice"] });
  });

  const verdict = (topic: string) => says(JSON.stringify({ topic }));
  const setUp = (scripts: Parameters<typeof setUpLine>[0]) => setUpLine(scripts, strict);

  test.each(bothWays)("end the request with a plain error, $way", async (fields) => {
    const { calls, settled, run } = await setUp({ a: [verdict("medical advice")] });
    const { response, body, trace } = await run({ fields });

    expect(response.status).toBe(400);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(JSON.parse(body).error).toEqual({
      message: expect.stringContaining("medical advice"),
      type: "invalid_request_error",
      param: null,
      code: "content_policy_violation",
    });
    expect(calls).toEqual(["a"]);
    expect(settled).toEqual([[expect.objectContaining({ attempt: 1, costMicroInr: 372 })]]);
    expect(trace).toMatchObject({
      ...{ status: 400, error: "content_policy_violation", costMicroInr: 372 },
      attempts: [{ provider: "a", purpose: "topic check", costMicroInr: 372 }],
    });
    // Nobody answered, and a model that only judges isn't the one who did.
    expect(trace.provider).toBeUndefined();
    expect(trace.model).toBeUndefined();
    expect(JSON.stringify(trace)).not.toContain("medical");
  });

  test.each(bothWays)("let other requests through, $way", async (fields) => {
    const { calls, settled, run } = await setUp({ a: [verdict("none of them"), says("Hello")] });
    const { response, body, trace } = await run({ fields });

    expect(response.status).toBe(200);
    expect(body).toContain("Hello");
    // Only what the caller got is about the answer. The check is on the bill, not in the reply.
    expect(body).not.toContain("none of them");
    expect(calls).toEqual(["a", "a"]);
    expect(settled).toEqual([
      [expect.objectContaining({ attempt: 1 }), expect.objectContaining({ attempt: 2 })],
    ]);
    expect(trace).toMatchObject({
      ...{ status: 200, provider: "a", model: "a-1", promptTokens: 3, costMicroInr: 744 },
      attempts: [{ purpose: "topic check" }, { provider: "a" }],
    });
    expect(trace.attempts?.[1]?.purpose).toBeUndefined();
  });

  test("are paid for before the caller hears of it", async () => {
    // Otherwise their next request could find the money still set aside.
    let settled = false;
    const limits: Options["limits"] = {
      admit: async () => async () => {
        await sleep(200);
        settled = true;
      },
    };
    const gateway = await startGateway(await scriptedProvider(verdict("politics")), { limits });
    const headers = { authorization: `Bearer ${strict}` };

    expect((await chat(gateway, question, { headers })).status).toBe(400);
    expect(settled).toBe(true);
  });

  test("are judged from the whole conversation, without personal data", async () => {
    const { sent, run } = await setUp({ a: [verdict("none of them"), says("Hello")] });
    const messages = [
      { role: "system", content: "Be brief" },
      { role: "user", content: "Call 98765 43210" },
      { role: "assistant", content: "Who?" },
      { role: "user", content: "Go on" },
    ];
    await run({ fields: { messages } });

    const [rules, material] = sent[0]?.messages ?? [];
    expect(rules?.content).toMatch(/- politics\n- medical advice$/);
    expect(JSON.parse(material?.content ?? "")).toEqual([
      messages[0],
      { role: "user", content: "Call [PHONE]" },
      ...messages.slice(2),
    ]);
    expect(sent[1]?.messages).toHaveLength(4);
    expect(sent[1]?.response_format).toBeUndefined();
  });

  test.each([
    ["fails", fails],
    ["gives no verdict", says("I'd rather not say")],
    ["says nothing", says("")],
    ["is cut off", says("{", "length")],
  ])("are judged by the next provider if one %s", async (_name, answer) => {
    const { calls, run } = await setUp({ a: [answer], b: [verdict("politics")] });
    const { response, trace } = await run();

    expect(response.status).toBe(400);
    expect(calls).toEqual(["a", "b"]);
    expect(trace.attempts).toMatchObject([
      { provider: "a", purpose: "topic check", error: expect.any(String) },
      { provider: "b", purpose: "topic check" },
    ]);
    expect(trace.attempts?.[1]?.error).toBeUndefined();
  });

  test("that nobody can judge stop the request", async () => {
    const { calls, run } = await setUp({ a: [fails], b: [says("No idea")] });
    const { response, body } = await run();

    expect(response.status).toBe(503);
    expect(JSON.parse(body).error.code).toBe("provider_unavailable");
    expect(calls).toEqual(["a", "b"]);
  });

  test("are judged by the cheapest, whoever the caller wants an answer from", async () => {
    const { calls, run } = await setUp({ a: [verdict("none of them")], b: [says("Hello")] });
    const { trace } = await run({ fields: { model: "b-1" } });

    expect(calls).toEqual(["a", "b"]);
    expect(trace).toMatchObject({ provider: "b", attempts: [{}, { reason: "named" }] });
  });

  test("have their check in what is set aside", async () => {
    const { holds, run } = await setUp({ a: [verdict("politics")] });
    await run({ fields: { max_tokens: 100 } });

    const { own, shared } = holds[0] ?? {};
    // The rules alone are several hundred tokens, and the question is about ten.
    expect(own?.tokens).toBeGreaterThan(500);
    expect(own?.tokens).toBeLessThan(1500);
    expect(shared).toEqual(own);
  });

  test("don't send a caller's question on after the caller has left", async () => {
    let begun = () => {};
    const asked = new Promise<void>((resolve) => (begun = resolve));
    const { calls, settled, send } = await setUp({
      a: [
        async (response) => {
          response.write(chunk({ role: "assistant", content: '{"topic":' }));
          begun();
          await sleep(300);
          response.end(chunk({ content: '"none of them"}' }, "stop"));
        },
        says("Hello"),
      ],
    });
    const left = new AbortController();
    const request = send({ signal: left.signal });
    await asked;
    left.abort();

    await expect(request).rejects.toThrow();
    await vi.waitFor(() => expect(settled).toHaveLength(1));
    await sleep(400);
    expect(calls).toEqual(["a"]);
    // We pay for the check, although its token counts never came.
    expect(settled).toEqual([[expect.objectContaining({ attempt: 1, estimated: true })]]);
    expect(settled[0]?.[0]?.inputTokens).toBeGreaterThan(400);
  });
});

describe("an answer in JSON", () => {
  const schema = {
    type: "object",
    properties: { decision: { enum: ["approve", "deny"] }, amount: { type: "integer" } },
    required: ["decision", "amount"],
    additionalProperties: false,
  };
  const response_format = { type: "json_schema", json_schema: { name: "refund", schema } };
  const good = '{"decision": "approve", "amount": 5}';
  const bad = '{"decision": "perhaps", "amount": "zebra"}';

  /** The text that the caller gets, after checking that a stream is as complete as any other. */
  function textOf(body: string, stream: boolean) {
    if (!stream) return JSON.parse(body).choices[0].message.content;
    const all = body.split("\n\n").filter(Boolean);
    expect(all.pop()).toBe("data: [DONE]");
    const pieces = all.map((event) => JSON.parse(event.replace("data: ", "")));
    const choices = pieces.flatMap(({ choices }) => choices);
    expect(choices[0].delta.role).toBe("assistant");
    expect(choices.map((choice) => choice.finish_reason).filter(Boolean)).toEqual(["stop"]);
    expect(pieces.at(-1)).toMatchObject({ choices: [], usage: counts });
    return choices.map(({ delta }) => delta.content ?? "").join("");
  }

  describe.each(bothWays)("$way", ({ stream }) => {
    const fields = { response_format, stream, stream_options: { include_usage: true } };

    test.each([
      ["as it is", good, good],
      ["without the code fence round it", `\`\`\`json\n${good}\n\`\`\`\n`, good],
    ])("reaches the caller %s when it fits", async (_name, answer, expected) => {
      const { calls, run } = await setUpLine({ a: [says(answer)] });
      const { response, body, trace } = await run({ fields });

      expect(response.status).toBe(200);
      expect(textOf(body, stream)).toBe(expected);
      expect(calls).toEqual(["a"]);
      expect(trace).toMatchObject({ status: 200, attempts: [{ provider: "a" }] });
      expect(trace.attempts?.[0]?.error).toBeUndefined();
    });

    test.each([
      ["doesn't fit", bad],
      ["isn't JSON", "I approve it, with 5 rupees"],
      ["is empty but for spaces", " \n"],
    ])("is asked for once more when it %s", async (_name, answer) => {
      const { calls, sent, settled, run } = await setUpLine({ a: [says(answer), says(good)] });
      const { response, body, trace } = await run({ fields });

      expect(response.status).toBe(200);
      expect(textOf(body, stream)).toBe(good);
      expect(calls).toEqual(["a", "a"]);
      // The same request again, with what went wrong.
      expect(sent[1]?.messages[0]).toEqual(sent[0]?.messages[0]);
      expect(sent[1]?.messages.at(-1)?.role).toBe("user");
      expect(sent[1]?.response_format).toEqual(sent[0]?.response_format);
      // Some providers refuse an empty message.
      const repeated = sent[1]?.messages.slice(1, -1);
      expect(repeated).toEqual(answer.trim() ? [{ role: "assistant", content: answer }] : []);
      expect(settled).toEqual([
        [
          expect.objectContaining({ attempt: 1, costMicroInr: 372 }),
          expect.objectContaining({ attempt: 2, costMicroInr: 372 }),
        ],
      ]);
      expect(trace).toMatchObject({
        ...{ status: 200, provider: "a", costMicroInr: 744 },
        attempts: [
          { error: "its answer doesn't fit the JSON schema" },
          { provider: "a", purpose: "repair" },
        ],
      });
      expect(trace.attempts?.[0]?.purpose).toBeUndefined();
      expect(trace.attempts?.[1]?.error).toBeUndefined();
    });

    test("is given up when the second one is wrong as well", async () => {
      const { calls, settled, run } = await setUpLine({ a: [says("zebra"), says(bad)] });
      const { response, body, trace } = await run({ fields });

      // Not a 5xx. The official libraries would try again, and pay again.
      expect(response.status).toBe(422);
      expect(response.headers.get("content-type")).toContain("application/json");
      const { error } = JSON.parse(body);
      expect(error).toMatchObject({
        type: "invalid_request_error",
        code: "json_validation_failed",
      });
      expect(error.message).toContain("/decision must be equal to one of the allowed values");
      expect(error.message).toContain("/amount must be integer");
      expect(calls).toEqual(["a", "a"]);
      expect(settled.flat().map(({ attempt }) => attempt)).toEqual([1, 2]);
      expect(trace).toMatchObject({
        ...{ status: 422, error: "json_validation_failed", costMicroInr: 744 },
        attempts: [
          { error: expect.stringContaining("JSON") },
          { purpose: "repair", error: expect.stringContaining("JSON") },
        ],
      });
      expect(JSON.stringify(trace)).not.toMatch(/zebra|perhaps/);
    });

    test.each([
      ["reached the token limit", "length", "max_completion_tokens"],
      ["was cut off by the provider's filter", "content_filter", "cut it off"],
    ])("isn't asked for again when it %s", async (_name, finish_reason, message) => {
      const { calls, settled, run } = await setUpLine({
        a: [says('{"decision": "app', finish_reason)],
      });
      const { response, body } = await run({ fields });

      expect(response.status).toBe(422);
      expect(JSON.parse(body).error).toMatchObject({
        code: "json_validation_failed",
        message: expect.stringContaining(message),
      });
      expect(calls).toEqual(["a"]);
      expect(settled).toHaveLength(1);
    });

    test("with a schema that nobody can follow is refused at once, and costs nothing", async () => {
      const { calls, holds, run } = await setUpLine({ a: [] });
      const wrong = { name: "x", schema: { type: "banana" } };
      const format = { type: "json_schema", json_schema: wrong };
      const { response, body } = await run({ fields: { stream, response_format: format } });

      expect(response.status).toBe(400);
      expect(JSON.parse(body).error.param).toBe("response_format.json_schema.schema");
      expect(calls).toEqual([]);
      expect(holds).toEqual([]);
    });
  });

  test("isn't checked when it is a tool call or a refusal", async () => {
    const call = { index: 0, id: "1", type: "function", function: { name: "f", arguments: "{}" } };
    const tools = [{ type: "function", function: { name: "f" } }];
    const { calls, run } = await setUpLine({
      a: [
        says("", "tool_calls", { tool_calls: [call] }),
        says("", "stop", { refusal: "I can't help with that" }),
      ],
    });
    const { index, ...whole } = call;

    const first = JSON.parse((await run({ fields: { response_format, tools } })).body);
    expect(first.choices[0]).toMatchObject({
      message: { content: null, tool_calls: [whole] },
      finish_reason: "tool_calls",
    });
    const second = JSON.parse((await run({ fields: { response_format } })).body);
    expect(second.choices[0].message.refusal).toBe("I can't help with that");
    expect(calls).toEqual(["a", "a"]);
  });

  test("keeps every tool call when it is streamed", async () => {
    const calls = ["f", "g"].map((name, index) => {
      return { index, id: name, type: "function", function: { name, arguments: '{"x":1}' } };
    });
    const tools = ["f", "g"].map((name) => ({ type: "function", function: { name } }));
    const { run } = await setUpLine({ a: [says("", "tool_calls", { tool_calls: calls })] });
    const { body } = await run({ fields: { response_format, tools, stream: true } });
    const pieces = body.split("\n\n").filter((event) => event.startsWith("data: {"));
    const choices = pieces.flatMap((event) => JSON.parse(event.slice(6)).choices);

    expect(choices.flatMap(({ delta }) => delta.tool_calls ?? [])).toEqual(calls);
    expect(choices.at(-1).finish_reason).toBe("tool_calls");
  });

  test("is corrected without calling any tool", async () => {
    const tools = [{ type: "function", function: { name: "f" } }];
    const { sent, run } = await setUpLine({ a: [says(bad), says(good)] });
    await run({ fields: { response_format, tools, tool_choice: "auto" } });

    // Claude refuses a conversation with tool calls in it if the tools are missing.
    expect(sent[1]).toMatchObject({ tools: sent[0]?.tools, tool_choice: "none" });
  });

  test("is corrected by the next provider if the first one fails", async () => {
    const { calls, run } = await setUpLine({ a: [says(bad), fails], b: [says(good)] });
    const { response, trace } = await run({ fields: { response_format } });

    expect(response.status).toBe(200);
    expect(calls).toEqual(["a", "a", "b"]);
    expect(trace).toMatchObject({
      provider: "b",
      attempts: [{}, { provider: "a", purpose: "repair" }, { provider: "b", purpose: "repair" }],
    });
  });

  test("without a schema must still be an object", async () => {
    const { calls, run } = await setUpLine({ a: [says("[1, 2]"), says('{"list": [1, 2]}')] });
    const { body } = await run({ fields: { response_format: { type: "json_object" } } });

    expect(JSON.parse(body).choices[0].message.content).toBe('{"list": [1, 2]}');
    expect(calls).toHaveLength(2);
  });

  test("isn't expected from anyone who didn't ask for it", async () => {
    const { calls, run } = await setUpLine({ a: [says("Hello")] });

    expect((await run({ fields: { response_format: { type: "text" } } })).response.status).toBe(
      200,
    );
    expect(calls).toHaveLength(1);
  });
});

describe("who may call", () => {
  test.each(["bearer", "BEARER", "Bearer "])("accepts the scheme written as %j", async (scheme) => {
    const headers = { authorization: `${scheme} ${key}` };

    expect((await chat(url, "hello", { headers })).status).toBe(200);
  });

  test.each([
    ["a key that was never made", () => `Bearer tomato_${"x".repeat(43)}`],
    ["part of a real key", () => `Bearer ${key.slice(0, -1)}`],
    ["a real key in the wrong case", () => `Bearer ${key.toUpperCase()}`],
    ["a real key without its scheme", () => key],
  ])("refuses %s", async (_name, authorization) => {
    const response = await chat(url, "hello", { headers: { authorization: authorization() } });

    expect(response.status).toBe(401);
    expect((await response.json()).error.code).toBe("invalid_api_key");
  });

  test("a stranger's message isn't even read", async () => {
    const response = await fetch(`${url}/v1/chat/completions`, { method: "POST", body: "{" });

    // Reading it first would give a 400.
    expect(response.status).toBe(401);
  });
});

describe("errors in the request", () => {
  test("name the field", async () => {
    const response = await chat(url, "", {
      fields: { messages: [{ role: "user", content: "a" }, { role: "wizard" }] },
    });

    expect(response.status).toBe(400);
    expect((await response.json()).error).toEqual({
      message: expect.stringMatching(/^messages\[1\]\.role: /),
      type: "invalid_request_error",
      param: "messages[1].role",
      code: null,
    });
  });

  test("a message that is far too long gets a 413 in the same shape", async () => {
    const response = await chat(url, "x".repeat(11 * 1024 * 1024));

    expect(response.status).toBe(413);
    expect((await response.json()).error.type).toBe("invalid_request_error");
  });

  test("a long message is fine", async () => {
    // Six times what Fastify accepts by default.
    expect((await chat(url, "x".repeat(6 * 1024 * 1024))).status).toBe(200);
  });

  test("an unknown address gets a 404 in the same shape", async () => {
    const response = await fetch(`${url}/v1/nothing`);

    expect(response.status).toBe(404);
    expect((await response.json()).error).toMatchObject({ type: "invalid_request_error" });
  });

  test("reads JSON sent without its content type, as curl -d does", async () => {
    const headers = { "content-type": "application/x-www-form-urlencoded" };

    expect((await chat(url, "hello", { headers })).status).toBe(200);
  });
});

describe.each(bothWays)("when the provider fails, $way", ({ stream }) => {
  test("its opinion that the request is wrong reaches the caller", async () => {
    const response = await chat(url, "[mock 400]", { fields: { stream } });

    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatchObject({
      message: "Mock 400",
      type: "invalid_request_error",
    });
  });

  // A 401 or 404 here is about our key or our model. Passed on, it would blame the caller.
  test.each(["401", "403", "404", "429", "500", "503", "drop"])(
    "%s becomes a clear 503",
    async (outcome) => {
      const response = await chat(url, `[mock ${outcome}]`, { fields: { stream } });

      expect(response.status).toBe(503);
      const { error } = await response.json();
      expect(error).toMatchObject({ type: "server_error", code: "provider_unavailable" });
      expect(error.message).not.toMatch(/mock/i);
    },
  );

  test("a provider that never answers is given up on, and hung up on", async () => {
    let hungUp = false;
    const provider = await scriptedProvider((response) =>
      response.on("close", () => {
        hungUp = true;
      }),
    );
    const gateway = await startGateway(provider, { timeLimit: 200 });

    expect((await chat(gateway, "hello", { fields: { stream } })).status).toBe(503);
    await vi.waitFor(() => expect(hungUp).toBe(true));
  });

  test("an address where nothing listens becomes a 503", async () => {
    const gateway = await startGateway(await closedAddress());

    expect((await chat(gateway, "hello", { fields: { stream } })).status).toBe(503);
  });

  test.each([
    ["a web page", "<h1>Bad gateway</h1>"],
    ["JSON without an answer", "{}"],
    ["a stream without an answer", "data: [DONE]\n\n"],
    ["an error marked as a success", 'data: {"error":{"message":"overloaded"}}\n\n'],
    ["nothing", ""],
  ])("%s with status 200 becomes a 503", async (_name, body) => {
    const gateway = await startGateway(await scriptedProvider((response) => response.end(body)));

    expect((await chat(gateway, "hello", { fields: { stream } })).status).toBe(503);
  });

  test("our log says why it can't be reached", async () => {
    const written = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const gateway = await startGateway(await closedAddress(), { logger: true });
    await chat(gateway, "hello", { fields: { stream } });

    expect(written.mock.calls.join("\n")).toContain("ECONNREFUSED");
  });

  test("our log never holds personal data from an address", async () => {
    const written = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const gateway = await startGateway(await closedAddress(), { logger: true });
    await fetch(`${gateway}/v1/asha@example.com?phone=98765+43210`);

    const log = written.mock.calls.join("\n");
    expect(log).toContain("/v1/[EMAIL]");
    expect(log).not.toMatch(/asha|98765|43210/);
  });

  test("our log says why, but never quotes a message", async () => {
    // At the start, because a JSON error quotes only the first ten characters.
    const provider = await scriptedProvider((response) =>
      response.end("data: +9876543210 called\n\n"),
    );
    const written = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const gateway = await startGateway(provider, { logger: true });
    await chat(gateway, "Call me on 9123456780", { fields: { stream } });

    const log = written.mock.calls.join("\n");
    expect(log).toContain("fake sent a reply we can't read");
    expect(log).not.toMatch(/98765|91234/);
    expect(log).not.toContain(key);
  });
});

describe("when a stream breaks off", () => {
  test.each<[string, (response: ServerResponse) => unknown]>([
    ["the connection dies", (response) => response.destroy()],
    ["it stops as if it were finished", (response) => response.end()],
    ["it says it is done without a reason", (response) => response.end("data: [DONE]\n\n")],
    ["it goes silent", () => {}],
    ["it sends rubbish", (response) => response.write("data: <h1>\n\n")],
  ])("the caller gets an error, not a short answer: %s", async (_name, breakOff) => {
    const provider = await scriptedProvider(async (response) => {
      response.write(chunk({ role: "assistant", content: "half an " }));
      await sleep(50);
      breakOff(response);
    });
    const gateway = await startGateway(provider, { timeLimit: 300 });
    const received = await events(await chat(gateway, "hello", { fields: { stream: true } }));

    expect(received[0].choices[0].delta.content).toBe("half an ");
    expect(received.at(-1)).toEqual({
      error: expect.objectContaining({ type: "server_error", code: "provider_unavailable" }),
    });
    expect(received).not.toContain("[DONE]");
  });

  test("a slow stream isn't cut off while pieces keep coming", async () => {
    const provider = await scriptedProvider(async (response) => {
      for (let i = 0; i < 8; i++) {
        response.write(chunk({ content: `${i} ` }));
        await sleep(100);
      }
      response.end(chunk({}, "stop"));
    });
    // Shorter than the whole answer, longer than any pause in it.
    const gateway = await startGateway(provider, { timeLimit: 400 });
    const received = await events(await chat(gateway, "hello", { fields: { stream: true } }));

    expect(received).toHaveLength(10);
    expect(received.at(-1)).toBe("[DONE]");
  });
});

describe("when the caller", () => {
  test.each(bothWays)("leaves, the provider is told to stop, $way", async ({ stream }) => {
    const arrived = Promise.withResolvers<void>();
    const stopped = Promise.withResolvers<void>();
    const provider = await scriptedProvider(async (response) => {
      response.on("close", () => stopped.resolve());
      arrived.resolve();
      if (stream) response.write(chunk({ role: "assistant", content: "one " }));
    });
    const gateway = await startGateway(provider);
    const leave = new AbortController();
    const reply = chat(gateway, "hello", { fields: { stream }, signal: leave.signal });
    // In one piece, leaving is what ends the request.
    const ended = stream ? reply : expect(reply).rejects.toThrow("aborted");
    await arrived.promise;
    if (stream) await (await reply).body?.getReader().read();
    leave.abort();

    await stopped.promise;
    await ended;
    // The gateway is unharmed.
    expect((await fetch(`${gateway}/health`)).status).toBe(200);
  });

  test("reads slowly, the provider has to wait instead of filling our memory", async () => {
    let sent = 0;
    const provider = await scriptedProvider(async (response) => {
      const piece = chunk({ content: "x".repeat(10_000) });
      while (!response.destroyed) {
        sent += piece.length;
        if (!response.write(piece)) await Promise.race([once(response, "drain"), sleep(20_000)]);
      }
    });
    const reply = await chat(await startGateway(provider), "hello", { fields: { stream: true } });

    // Nobody reads the reply, so what is on its way must stop growing.
    await vi.waitFor(
      async () => {
        const before = sent;
        await sleep(300);
        expect(sent).toBe(before);
      },
      { timeout: 8000 },
    );
    expect(sent).toBeGreaterThan(10_000);
    expect(sent).toBeLessThan(20_000_000);
    await reply.body?.cancel();
    // They left while we waited for them to read, and what had arrived is still paid for.
    const id = reply.headers.get("x-request-id");
    await vi.waitFor(() => expect(bills.filter((bill) => bill.id === id)).toHaveLength(1));
  }, 10_000);

  test("stops reading for good, the provider isn't kept waiting forever", async () => {
    const stopped = Promise.withResolvers<void>();
    const provider = await scriptedProvider(async (response) => {
      response.on("close", () => stopped.resolve());
      const piece = chunk({ content: "x".repeat(10_000) });
      while (!response.destroyed) {
        if (!response.write(piece)) await Promise.race([once(response, "drain"), stopped.promise]);
      }
    });
    const gateway = await startGateway(provider, { timeLimit: 500 });
    const reply = await chat(gateway, "hello", { fields: { stream: true } });

    await stopped.promise;
    await reply.body?.cancel();
  });
});

describe("when Postgres", () => {
  test("is down, a valid key gets a 503 and not a 401", async () => {
    const db = connect("postgres://someone@127.0.0.1:1/private");
    const response = await chat(await startGateway(await closedAddress(), { db }), "hello");

    expect(response.status).toBe(503);
    expect(await response.text()).not.toMatch(/select|127\.0\.0\.1|ECONNREFUSED|private/i);
  });

  test("accepts a question but never answers it, the request ends anyway", async () => {
    const { rows } = await database.db.$client.query("SELECT current_database() AS name");
    const db = connect(`postgres://postgres@127.0.0.1:5440/${rows[0].name}`, 300);
    cleanUps.push(() => db.$client.end());
    const gateway = await startGateway(await closedAddress(), { db });

    // A migration can hold a lock like this one.
    const locker = await database.db.$client.connect();
    await locker.query("BEGIN; LOCK TABLE api_keys IN ACCESS EXCLUSIVE MODE");
    const statuses = await Promise.all(
      Array.from({ length: 15 }, async () => (await chat(gateway, "hello")).status),
    );
    await locker.query("ROLLBACK");
    locker.release();

    // More requests than connections, so the last ones had to wait for a free connection as well.
    expect(new Set(statuses)).toEqual(new Set([503]));
    // It recovers by itself. The provider is the one that is missing now.
    const { error } = await (await chat(gateway, "hello")).json();
    expect(error.code).toBe("provider_unavailable");
  });
});

describe("what a request costs", () => {
  /** The costs of the one request that `act` makes. It must be settled exactly once. */
  async function costsOf(act: () => Promise<Response>) {
    const response = await act();
    const id = response.headers.get("x-request-id");
    await response.text().catch(() => {});
    const mine = () => bills.filter((bill) => bill.id === id);
    await vi.waitFor(() => expect(mine()).not.toHaveLength(0));
    await sleep(50);
    expect(mine()).toHaveLength(1);
    return mine()[0]?.costs;
  }

  const cost = (fields: Partial<Cost>) => ({
    ...{ attempt: 1, provider: "fake", model: "fake-1", inputTokens: 3, outputTokens: 1 },
    ...{ cachedTokens: 0, cacheWriteTokens: 0, estimated: false, usdToInr: 93, costMicroInr: 372 },
    ...fields,
  });

  test.each(bothWays)("follows from the provider's counts, $way", async (fields) => {
    const provider = await scriptedProvider((response) => {
      response.write(chunk({ role: "assistant", content: "hi" }, "stop"));
      response.end(`data: ${JSON.stringify({ choices: [], usage: counts })}\n\n`);
    });
    const gateway = await startGateway(provider);

    expect(await costsOf(() => chat(gateway, "hello", { fields }))).toEqual([cost({})]);
  });

  test("includes an attempt that broke off and was replaced", async () => {
    const text = "[mock drop-midway,ok replaced] one two three four";
    const costs = await costsOf(() => chat(url, text));

    // The fake LLM counts words, and we count letters.
    expect(costs).toEqual([
      cost({ attempt: 1, estimated: true, ...anyAmounts }),
      cost({ attempt: 2, estimated: false, ...anyAmounts }),
    ]);
    expect(costs?.[0]?.outputTokens).toBeGreaterThan(0);
    expect(costs?.[1]?.inputTokens).toBe(7);
  });

  test.each(["[mock 400]", "[mock 429]", "[mock 500]", "[mock drop]"])(
    "is nothing when the provider doesn't take it: %s",
    async (text) => {
      expect(await costsOf(() => chat(url, text))).toEqual([]);
    },
  );

  test("is an estimate when the provider takes it and then says nothing", async () => {
    const provider = await scriptedProvider((response) => response.flushHeaders());
    const gateway = await startGateway(provider, { timeLimit: 200 });

    expect(await costsOf(() => chat(gateway, "hello"))).toEqual([
      cost({ estimated: true, ...anyAmounts, outputTokens: 0 }),
    ]);
  });

  test("is an estimate when a stream breaks off, and counts what had arrived", async () => {
    const provider = await scriptedProvider(async (response) => {
      response.write(chunk({ role: "assistant", content: "x".repeat(4000) }));
      await sleep(50);
      response.destroy();
    });
    const gateway = await startGateway(provider);
    const fields = { stream: true };

    expect(await costsOf(() => chat(gateway, "hello", { fields }))).toEqual([
      cost({ estimated: true, ...anyAmounts, outputTokens: 1000 }),
    ]);
  });

  test("is an estimate when the caller leaves in the middle", async () => {
    const provider = await scriptedProvider((response) => {
      response.write(chunk({ role: "assistant", content: "x".repeat(4000) }));
    });
    const gateway = await startGateway(provider);

    const costs = await costsOf(async () => {
      const response = await chat(gateway, "hello", { fields: { stream: true } });
      const reader = response.body?.getReader();
      await reader?.read();
      await reader?.cancel();
      return new Response(null, { headers: response.headers });
    });
    expect(costs).toEqual([cost({ estimated: true, ...anyAmounts, outputTokens: 1000 })]);
  });

  test.each(bothWays)("is settled once, whenever the caller leaves, $way", async (fields) => {
    const admitted: string[] = [];
    const settled: string[] = [];
    const limits: Options["limits"] = {
      async admit(id) {
        admitted.push(id);
        return async () => void settled.push(id);
      },
    };
    const gateway = await startGateway(await startProvider(createMockProvider(providerKey)), {
      limits,
    });
    const askAll = async (leaveAfter?: (i: number) => number) => {
      const asked = Array.from({ length: 60 }, async (_, i) => {
        const signal = leaveAfter && AbortSignal.timeout(Math.round(leaveAfter(i)));
        return (await chat(gateway, "one two", { fields, signal })).text();
      });
      return new Set((await Promise.allSettled(asked)).map(({ status }) => status));
    };
    const start = performance.now();
    expect(await askAll()).toEqual(new Set(["fulfilled"]));
    const longest = performance.now() - start;

    // Some leave before the answer begins, some while it runs, and most often some when it
    // is over. On a busy computer everyone may leave earlier.
    const outcomes = await askAll((i) => (longest * i) / 50);
    expect(outcomes).toContain("rejected");
    await vi.waitFor(() => expect(settled.toSorted()).toEqual(admitted.toSorted()));
    await sleep(100);
    expect(settled).toHaveLength(admitted.length);
  });

  test.each([
    ["an answer in one piece", "hello", false],
    ["a streamed answer", "hello", true],
    ["an error", "[mock 500]", false],
    ["an error instead of a stream", "[mock 500]", true],
    ["a stream that breaks off", "[mock drop-midway] one two three", true],
  ])("is settled before the caller has the end of %s", async (_name, text, stream) => {
    // Otherwise their next request could find the money still set aside.
    let settled = false;
    const limits: Options["limits"] = {
      admit: async () => async () => {
        await sleep(200);
        settled = true;
      },
    };
    const gateway = await startGateway(await startProvider(createMockProvider(providerKey)), {
      limits,
    });
    await (await chat(gateway, text, { fields: { stream } })).text();

    expect(settled).toBe(true);
  });
});

describe("what is set aside for a request", () => {
  /** What a gateway with a cheap and a dear provider asks for. */
  async function holdFor(fields: object, headers = {}) {
    const holds: Parameters<Limits["admit"]>[2][] = [];
    const server = await startProvider(createMockProvider(providerKey));
    const app = createGateway({
      ...{ db: database.db, traces: queue, breakers, cache: noCache, usdToInr: 100 },
      providers: [
        { ...fake(server), name: "cheap" },
        { ...fake(server), name: "dear", price: { input: 1, output: 10 } },
      ],
      limits: {
        async admit(_id, _team, hold) {
          holds.push(hold);
          return async () => {};
        },
      },
    });
    cleanUps.push(() => app.close());
    await chat(await app.listen({ port: 0, host: "127.0.0.1" }), "hello", { fields, headers });
    return holds[0];
  }

  /** The question itself is about ten tokens. */
  const about = (number: number) => ({
    asymmetricMatch: (other: number) => other > number && other < number + 20 * 100,
  });

  test("is the caller's own limit, for the team and for the cap", async () => {
    const hold = { microInr: about(100 * 100), tokens: about(100) };

    expect(await holdFor({ max_tokens: 100 })).toEqual({ own: hold, shared: hold });
  });

  test("without a limit is the longest answer for the team, and a long one for the cap", async () => {
    expect(await holdFor({})).toEqual({
      own: { microInr: about(128_000 * 100), tokens: about(128_000) },
      shared: { microInr: about(16_000 * 100), tokens: about(16_000) },
    });
  });

  test("goes by the price of who will answer, which isn't a provider that chaos fails", async () => {
    const headers = { "x-tomato-chaos": "fail-provider=cheap" };

    expect((await holdFor({ max_tokens: 100 }, headers))?.own.microInr).toEqual(
      about(100 * 10 * 100),
    );
  });
});

describe("a request over a limit", () => {
  const limits = (retryAfter?: number): Options["limits"] => ({
    admit: async () => {
      throw new ApiError(429, "Too much", { code: "some_code", retryAfter });
    },
  });

  test.each(bothWays)("gets a 429 that no library retries, $way", async (fields) => {
    let called = false;
    const provider = await scriptedProvider((response) => {
      called = true;
      response.end();
    });
    const gateway = await startGateway(provider, { limits: limits(42) });
    const begin = traces.length;
    const response = await chat(gateway, "hello", { fields });

    expect(response.status).toBe(429);
    expect(response.headers.get("x-should-retry")).toBe("false");
    expect(response.headers.get("retry-after")).toBe("42");
    expect(await response.json()).toEqual({
      error: { message: "Too much", type: "rate_limit_error", param: null, code: "some_code" },
    });
    expect(called).toBe(false);
    await vi.waitFor(() => expect(traces.length).toBeGreaterThan(begin));
    expect(traces.at(-1)).toMatchObject({ status: 429, error: "some_code", stream: fields.stream });
  });

  test("isn't told to wait when waiting won't help", async () => {
    const gateway = await startGateway(await closedAddress(), { limits: limits() });

    expect((await chat(gateway, "hello")).headers.has("retry-after")).toBe(false);
  });

  test("but with a mistake in it gets a 400, and takes nothing from any limit", async () => {
    const gateway = await startGateway(await closedAddress(), { limits: limits() });

    expect((await chat(gateway, "hello", { fields: { messages: [] } })).status).toBe(400);
  });
});

describe("the trace", () => {
  /** Every trace of the gateway that `act` calls. There must be exactly one per request. */
  async function tracesOf(act: () => unknown, expected = 1) {
    // By their start, because requests of earlier tests may still end during this one.
    const begin = new Date();
    const mine = () => traces.filter(({ startedAt }) => startedAt >= begin);
    await act();
    await vi.waitFor(() => expect(mine().length).toBeGreaterThanOrEqual(expected));
    await sleep(50);
    expect(mine()).toHaveLength(expected);
    return mine();
  }
  const traceOf = async (act: () => unknown) => (await tracesOf(act))[0] as Trace;

  test.each(bothWays)("of an answer, $way", async ({ stream }) => {
    const provider = await scriptedProvider(async (response) => {
      response.write(chunk({ role: "assistant", content: "" }));
      await sleep(200);
      response.write(chunk({ content: "hi" }));
      await sleep(200);
      response.write(chunk({}, "stop"));
      response.end(`data: ${JSON.stringify({ choices: [], usage: counts })}\n\n`);
    });
    const gateway = await startGateway(provider);
    let id: string | null = null;
    const trace = await traceOf(async () => {
      const response = await chat(gateway, "hello", { fields: { stream } });
      id = response.headers.get("x-request-id");
      await response.text();
    });

    expect(trace).toEqual({
      id,
      teamId: expect.stringMatching(/^[\da-f-]{36}$/),
      startedAt: expect.any(Date),
      requestedModel: "auto",
      route: "default",
      provider: "fake",
      model: "fake-1",
      attempts: [
        {
          provider: "fake",
          model: "fake-1",
          reason: "cheapest",
          durationMs: expect.any(Number),
          costMicroInr: 372,
        },
      ],
      stream,
      cache: "miss",
      status: 200,
      durationMs: expect.any(Number),
      promptTokens: 3,
      completionTokens: 1,
      costMicroInr: 372,
      ...(stream && { firstTokenMs: expect.any(Number) }),
    });
    expect(trace.durationMs).toBeGreaterThan(390);
    // The empty piece at the start isn't an answer yet.
    const begun = stream ? trace.firstTokenMs : trace.attempts?.[0]?.durationMs;
    expect(begun).toBeGreaterThan(190);
    expect(begun).toBeLessThan(trace.durationMs - 150);
  });

  test("of a stream that calls a tool also has a time for its first piece", async () => {
    const call = { index: 0, id: "1", type: "function", function: { name: "a", arguments: "{}" } };
    const provider = await scriptedProvider((response) => {
      response.write(chunk({ role: "assistant", tool_calls: [call] }));
      response.end(chunk({}, "tool_calls"));
    });
    const gateway = await startGateway(provider);
    const trace = await traceOf(async () =>
      (await chat(gateway, "hello", { fields: { stream: true } })).text(),
    );

    expect(trace).toMatchObject({ status: 200, firstTokenMs: expect.any(Number) });
  });

  test("says which session a request belongs to, also when it is refused", async () => {
    const session = randomUUID();
    const headers = { "x-tomato-session": session };
    const answered = await traceOf(() => chat(url, "hello", { headers }));
    const refused = await traceOf(() => chat(url, "hello", { headers, fields: { messages: [] } }));

    expect([answered, refused]).toMatchObject([
      { session, status: 200 },
      { session, status: 400 },
    ]);
  });

  test.each(["", "chat-1", "+91 98765 43210"])("refuses %j as a session", async (session) => {
    const trace = await traceOf(async () => {
      const response = await chat(url, "hello", { headers: { "x-tomato-session": session } });
      expect(response.status).toBe(400);
      const { error } = await response.json();
      expect(error).toMatchObject({ code: "invalid_session" });
      expect(error.message).toContain("X-Tomato-Session");
    });

    expect(trace.session).toBeUndefined();
  });

  test.each<[string, Extra & { body?: string }, Partial<Trace>]>([
    [
      "with a wrong key",
      { headers: { authorization: "Bearer nobody" } },
      { status: 401, error: "invalid_api_key" },
    ],
    ["that isn't JSON", { body: "call 9123456780" }, { status: 400 }],
    ["with a wrong field", { fields: { messages: "9123456780" } }, { status: 400 }],
    ["that is too long", { body: "9123456780".repeat(1_100_000) }, { status: 413 }],
  ])("of a refused request: one %s", async (_name, { body, headers, fields }, expected) => {
    const trace = await traceOf(async () => {
      const sent = body
        ? fetch(`${url}/v1/chat/completions`, {
            method: "POST",
            headers: { authorization: `Bearer ${key}` },
            body,
          })
        : chat(url, "hello", { headers, fields });
      expect((await sent).status).toBe(expected.status);
    });

    expect(trace).toMatchObject(expected);
    expect(trace.teamId === undefined).toBe(expected.status === 401);
    expect(trace.provider).toBeUndefined();
    expect(trace.attempts).toBeUndefined();
    expect(JSON.stringify(trace)).not.toContain("9123456780");
  });

  test.each(bothWays)("says why a provider failed, $way", async (fields) => {
    const trace = await traceOf(() => chat(url, "[mock 500]", { fields }));

    expect(trace).toMatchObject({
      provider: "fake",
      model: "fake-1",
      status: 503,
      error: "fake answered with status 500",
      attempts: [
        { reason: "cheapest", error: "fake answered with status 500" },
        { reason: "retry", error: "fake answered with status 500" },
      ],
    });
    expect(trace.promptTokens).toBeUndefined();
  });

  test.each(bothWays)("never holds a provider's words, $way", async ({ stream }) => {
    const error = { message: "We can't call 9123456780", code: null };
    const provider = await scriptedProvider((response) =>
      response.writeHead(400).end(JSON.stringify({ error })),
    );
    const gateway = await startGateway(provider);
    const trace = await traceOf(() => chat(gateway, "9123456780", { fields: { stream } }));

    expect(trace.status).toBe(400);
    expect(JSON.stringify(trace)).not.toContain("9123456780");
  });

  test("of a stream that breaks off says it failed, although the caller first saw a 200", async () => {
    const trace = await traceOf(async () => {
      const response = await chat(url, "[mock drop-midway] one two three", {
        fields: { stream: true },
      });
      expect(response.status).toBe(200);
      await response.text();
    });

    const error = expect.stringMatching(/^fake /);
    expect(trace).toMatchObject({ status: 503, error, attempts: [{ error, estimated: true }] });
    expect(trace.costMicroInr).toBeGreaterThan(0);
  });

  test("shows what each attempt cost, and all of them together", async () => {
    const trace = await traceOf(() => chat(url, "[mock 500,ok costs] one two"));
    const [failed, answered] = trace.attempts ?? [];

    expect(failed?.costMicroInr).toBe(0);
    expect(answered?.costMicroInr).toBeGreaterThan(0);
    expect(trace.costMicroInr).toBe(answered?.costMicroInr);
  });

  test.each(bothWays)("of a caller who left, $way", async ({ stream }) => {
    const arrived = Promise.withResolvers<void>();
    const provider = await scriptedProvider((response) => {
      if (stream) response.write(chunk({ role: "assistant", content: "one " }));
      arrived.resolve();
    });
    const gateway = await startGateway(provider);
    const trace = await traceOf(async () => {
      const leave = new AbortController();
      const reply = chat(gateway, "hello", { fields: { stream }, signal: leave.signal });
      const ended = stream ? reply : expect(reply).rejects.toThrow("aborted");
      await arrived.promise;
      if (stream) await (await reply).body?.getReader().read();
      leave.abort();
      await ended;
    });

    expect(trace).toMatchObject({ provider: "fake", status: 499 });
    expect(trace.attempts).toHaveLength(1);
    expect(trace.error).toBeUndefined();
    // In one piece, the provider hadn't even taken the request.
    expect(Boolean(trace.costMicroInr)).toBe(stream);
  });

  test("of callers who hang up at the last line of a complete answer says 200", async () => {
    const { port } = new URL(url);
    const body = '{"model":"auto","stream":true,"messages":[{"role":"user","content":"hi"}]}';
    const readToLastLine = () =>
      new Promise<void>((left) => {
        const socket = openSocket(Number(port), "127.0.0.1", () =>
          socket.write(
            `POST /v1/chat/completions HTTP/1.1\r\nhost: x\r\nauthorization: Bearer ${key}\r\n` +
              `content-length: ${body.length}\r\n\r\n${body}`,
          ),
        );
        socket.on("data", (data) => data.includes("[DONE]") && socket.resetAndDestroy());
        socket.on("close", () => left());
      });
    const all = await tracesOf(() => Promise.all(Array.from({ length: 50 }, readToLastLine)), 50);

    expect(all.map(({ status }) => status)).toEqual(all.map(() => 200));
  });

  test("keeps strange model names short and harmless", async () => {
    const model = `a\0b${"é".repeat(500)}`;
    const trace = await traceOf(() => chat(url, "hello", { fields: { model } }));

    expect(trace.requestedModel).toBe(`a?b${"?".repeat(97)}`);
  });

  test("holds no personal data, even if someone sends it as the model", async () => {
    // Cut after a hundred characters, half of the number would be left.
    const model = `${"x".repeat(93)} 98765 43210`;
    const trace = await traceOf(() => chat(url, "hello", { fields: { model } }));

    expect(trace.requestedModel).toBe(`${"x".repeat(93)} [PHONE`);
  });

  test("isn't made for the health check or an unknown address", async () => {
    await tracesOf(async () => {
      await fetch(`${url}/health`);
      await fetch(`${url}/v1/nothing`);
    }, 0);
  });
});

test("a key works on the very next request", async () => {
  const fresh = await createTeam(database.db, {});
  const response = await chat(url, "hello", { headers: { authorization: `Bearer ${fresh}` } });

  expect(response.status).toBe(200);
});

test("the health check needs no key, and answers without Postgres or a provider", async () => {
  const db = connect("postgres://someone@127.0.0.1:1/private");
  const gateway = await startGateway(await closedAddress(), { db });

  expect((await fetch(`${gateway}/health`)).status).toBe(200);
});

test("a restart is announced first, and until it begins, requests are answered", async () => {
  const provider = await startProvider(createMockProvider(providerKey));
  const app = createTestGateway(provider, { noticeMs: 500 });
  const gateway = await app.listen({ port: 0, host: "127.0.0.1" });
  expect((await fetch(`${gateway}/health`)).status).toBe(200);

  const closed = app.close();
  // The proxy asks this, and then sends new requests to the other gateway.
  await vi.waitFor(async () => expect((await fetch(`${gateway}/health`)).status).toBe(503));
  // Some are on their way before it has asked.
  expect((await chat(gateway, "hello")).status).toBe(200);
  await closed;
  await expect(chat(gateway, "hello")).rejects.toThrow("fetch failed");
});

test("a restart lets open streams finish, and then doesn't wait around", async () => {
  const provider = await startProvider(createMockProvider(providerKey));
  const app = createTestGateway(provider, {});
  const gateway = await app.listen({ port: 0, host: "127.0.0.1" });
  const words = Array.from({ length: 40 }, (_, i) => `word${i}`).join(" ");
  const response = await chat(gateway, words, { fields: { stream: true } });

  const closed = app.close();
  const received = await events(response);
  const finished = performance.now();
  await closed;
  // Its trace is in the queue by then, and not lost with the process.
  expect(traces.at(-1)?.id).toBe(response.headers.get("x-request-id"));

  expect(received.at(-1)).toBe("[DONE]");
  expect(received.map((piece) => piece.choices?.[0]?.delta.content ?? "").join("")).toContain(
    words,
  );
  expect(performance.now() - finished).toBeLessThan(1000);
  await expect(chat(gateway, "hello")).rejects.toThrow("fetch failed");
});
