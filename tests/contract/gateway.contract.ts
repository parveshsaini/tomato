import OpenAI from "openai";
import { beforeEach, describe, expect, test } from "vitest";
import {
  ask,
  chat,
  codeWord,
  createTeam,
  defaults,
  expectError,
  expectUsage,
  http,
  ownKey,
  type Params,
  sdk,
  system,
  user,
} from "./client.ts";
import {
  answerQuestion,
  bothWays,
  callTool,
  runAgent,
  weatherQuestion,
  weatherReport,
  weatherTool,
} from "./scenarios.ts";

// These also pass against OpenAI's own API. If one fails there, the test is wrong.

const messages = [user("Say hello")];

const timeTool = {
  type: "function",
  function: { ...weatherTool.function, name: "get_time", description: "Get the local time" },
};
const callBoth = {
  messages: [user("Call both tools for Mumbai now: get_weather and get_time.")],
  tools: [weatherTool, timeTool],
};

let key: string;
beforeEach(async () => {
  key = await createTeam();
});

describe.each(bothWays)("$way", ({ stream }) => {
  test("answers a question", () => answerQuestion(key, stream));

  test("calls a tool", () => callTool(key, stream));

  test("uses a tool's result in its answer", () => runAgent(key, stream));

  test("keeps two tool calls apart", async () => {
    const { toolCalls } = await ask(key, { ...callBoth, stream });

    expect(toolCalls.map((call) => call.function.name).sort()).toEqual(["get_time", "get_weather"]);
    for (const call of toolCalls) {
      expect(JSON.parse(call.function.arguments).city).toMatch(/mumbai/i);
    }
  });

  test("calls one tool at a time when asked to", async () => {
    const { toolCalls } = await ask(key, { ...callBoth, parallel_tool_calls: false, stream });

    expect(toolCalls).toHaveLength(1);
  });

  test("accepts a tool conversation it didn't take part in", async () => {
    const word = codeWord();
    const answer = await ask(key, {
      messages: [
        user("Where is my order TOM-1042?"),
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_made_up_1",
              type: "function",
              function: { name: "get_order", arguments: '{"order_id":"TOM-1042"}' },
            },
          ],
        },
        { role: "tool", tool_call_id: "call_made_up_1", content: `{"rider_name":"${word}"}` },
        user("What is the rider's name?"),
      ],
      stream,
    });

    expect(answer.text.toLowerCase()).toContain(word);
  });

  test("follows the system prompt and remembers the conversation", async () => {
    const [ending, name] = [codeWord(), codeWord()];
    const answer = await ask(key, {
      messages: [
        system(`End every reply with the word "${ending}".`),
        user(`My cat is called ${name}.`),
        { role: "assistant", content: "What a nice name!" },
        user("What is my cat called?"),
      ],
      stream,
    });

    expect(answer.text.toLowerCase()).toContain(name);
    expect(answer.text.toLowerCase()).toContain(ending);
  });

  test("follows every instruction, not only the first or the last", async () => {
    const [customer, driver] = [codeWord(), codeWord()];
    const answer = await ask(key, {
      messages: [
        system(`The customer's nickname is ${customer}.`),
        user("Hello"),
        { role: "assistant", content: "Hello! How can I help?" },
        system(`The driver's nickname is ${driver}.`),
        user("What are the nicknames of the customer and the driver?"),
      ],
      stream,
    });

    expect(answer.text.toLowerCase()).toContain(customer);
    expect(answer.text.toLowerCase()).toContain(driver);
  });

  test("accepts a message made of parts", async () => {
    const word = codeWord();
    const answer = await ask(key, {
      messages: [
        user([
          { type: "text", text: "Repeat this word and nothing else:" },
          { type: "text", text: word },
        ]),
      ],
      stream,
    });

    expect(answer.text.toLowerCase()).toContain(word);
  });

  test("keeps Hindi, emoji and the rupee sign intact", async () => {
    const text = "नमस्ते दुनिया 🍅 ₹500";
    const answer = await ask(key, {
      messages: [user(`Repeat this text exactly and nothing else: ${text}`)],
      stream,
    });

    expect(answer.text).toContain(text);
  });

  test("says when the token limit cut the answer off", async () => {
    const answer = await ask(key, {
      messages: [user("Write a long story about a lost tomato that travels across India.")],
      max_completion_tokens: 10,
      stream,
    });

    expect(answer.finishReason).toBe("length");
  });

  test("refuses an unknown key with a plain JSON error", async () => {
    const error = await expectError(await chat("not-a-real-key", { messages, stream }), 401);

    expect(error.code).toBe("invalid_api_key");
  });
});

test("a streamed answer arrives piece by piece, not all at the end", async () => {
  const answer = await ask(key, {
    messages: [user("Count from one to sixty in words, separated by spaces.")],
    stream: true,
  });

  expect(answer.chunks.length).toBeGreaterThan(3);
  expect(answer.streamedFor).toBeGreaterThan(50);
});

test("a stream ends with token counts when asked", async () => {
  const { chunks } = await ask(key, {
    messages,
    stream: true,
    stream_options: { include_usage: true },
  });

  const last = chunks.at(-1);
  expect(last?.choices).toEqual([]);
  expectUsage(last?.usage);
});

test("a stream has no extra chunk when token counts weren't asked for", async () => {
  const { chunks } = await ask(key, { messages, stream: true });

  // Many clients read choices[0] without checking that it exists.
  for (const chunk of chunks) expect(chunk.choices).toHaveLength(1);
});

test("requests at the same time each get their own answer", async () => {
  await Promise.all(Array.from({ length: 10 }, (_, i) => answerQuestion(key, i % 2 === 0)));
});

test.each<{ name: string; headers: Record<string, string> }>([
  { name: "no authorization header", headers: {} },
  { name: "an empty key", headers: { authorization: "Bearer " } },
  { name: "another kind of authorization", headers: { authorization: "Basic dGVzdDp0ZXN0" } },
])("refuses $name", async ({ headers }) => {
  const response = await http("/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ ...defaults, messages }),
  });

  await expectError(response, 401);
});

test.each<{ name: string; params: Params }>([
  { name: "no messages", params: {} },
  { name: "an empty list of messages", params: { messages: [] } },
  { name: "messages that aren't a list", params: { messages: "hello" } },
  { name: "an unknown role", params: { messages: [{ role: "wizard", content: "hello" }] } },
  { name: "a negative token limit", params: { messages, max_completion_tokens: -5 } },
])("refuses $name", async ({ params }) => {
  await expectError(await chat(key, params), 400);
});

test("refuses a body that isn't JSON", async () => {
  const response = await http("/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: '{"model": "auto", "messages": [',
  });

  await expectError(response, 400);
});

describe("the official OpenAI library", () => {
  test("streams an answer", async () => {
    const word = codeWord();
    const stream = sdk(key).chat.completions.stream({
      ...defaults,
      messages: [{ role: "user", content: `Repeat this word and nothing else: ${word}` }],
    });

    expect((await stream.finalContent())?.toLowerCase()).toContain(word);
  });

  test.each(bothWays)("runs a tool by itself, $way", async ({ stream }) => {
    const word = codeWord();
    const cities: string[] = [];
    const request = {
      ...defaults,
      messages: [{ role: "user", content: weatherQuestion }],
      tools: [
        {
          type: "function",
          function: {
            ...weatherTool.function,
            parse: JSON.parse,
            function: ({ city }: { city: string }) => {
              cities.push(city);
              return weatherReport(word);
            },
          },
        },
      ],
      stream,
    };
    const answer = await sdk(key).chat.completions.runTools(request).finalContent();

    expect(cities.join()).toMatch(/mumbai/i);
    expect(answer?.toLowerCase()).toContain(word);
  });

  test("reports a wrong key as an authentication error", async () => {
    const request = sdk("not-a-real-key").chat.completions.create({
      ...defaults,
      messages: [{ role: "user", content: "Say hello" }],
    });

    await expect(request).rejects.toThrow(OpenAI.AuthenticationError);
  });
});

// OpenAI's newest models refuse some of these settings. A gateway must hide such differences.
describe.skipIf(ownKey)("settings that some providers refuse", () => {
  test.each(bothWays)("a short limit still leaves visible text, $way", async ({ stream }) => {
    const answer = await ask(key, {
      messages,
      temperature: 0,
      // The older name for the limit, which most code still uses.
      max_tokens: 20,
      max_completion_tokens: undefined,
      stream,
    });

    expect(answer.text).toMatch(/\S/);
  });

  test("optional and unknown fields don't cause an error", async () => {
    const answer = await ask(key, {
      messages,
      temperature: 0.7,
      top_p: 0.9,
      seed: 7,
      presence_penalty: 0.5,
      frequency_penalty: 0.5,
      user: "customer-42",
      n: 1,
      metadata: { feature: "refunds" },
      a_field_from_the_future: true,
    });

    expect(answer.text).toMatch(/\S/);
  });
});
