import { readFile } from "node:fs/promises";
import { afterEach, describe, expect, test, vi } from "vitest";
import { chatRequest } from "./chat-request.ts";
import { newMeter } from "./cost.ts";
import { ApiError, ProviderError } from "./errors.ts";
import { type Chunk, join, type Provider, stream } from "./provider.ts";

const openai: Provider = {
  ...{ name: "fake", url: "http://provider/v1", apiKey: "secret", model: "fake-1" },
  format: "openai",
};
const claude: Provider = { ...openai, format: "claude" };
const limits = { caller: new AbortController().signal, toBegin: 1000, toContinue: 1000 };
const counting = /^one two three .* eleven twelve\s*$/i;

afterEach(() => vi.restoreAllMocks());

/** What a real provider sent once. recordings/record.ts asks them again. */
function recording(name: string) {
  return readFile(`${import.meta.dirname}/../recordings/${name}.txt`, "utf8");
}

function replyWith(body: string, status = 200) {
  vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(body, { status }));
}

const request = (fields: object = {}) =>
  chatRequest.parse({ model: "auto", messages: [{ role: "user", content: "hello" }], ...fields });

async function wholeAnswer(provider: Provider, fields?: object) {
  const { choices, usage } = await join(stream(provider, request(fields), limits, newMeter()));
  return { ...choices[0], usage };
}

const allPieces = (provider: Provider, fields?: object): Promise<Chunk[]> =>
  Array.fromAsync(stream(provider, request(fields), limits, newMeter()));

/** Puts streamed tool calls together by their number, as every client does. */
function joinCalls(pieces: Chunk[]) {
  const calls: { id?: string; name?: string; arguments: string }[] = [];
  for (const part of pieces.flatMap((piece) => piece.choices[0]?.delta.tool_calls ?? [])) {
    const index = part.index ?? Number.NaN;
    calls[index] ??= { id: part.id, name: part.function?.name, arguments: "" };
    calls[index].arguments += part.function?.arguments ?? "";
  }
  return calls;
}

/** The last counts in a recording, in OpenAI's words. Gemini repeats them in every piece. */
function countsIn(recorded: string) {
  const counts = [...recorded.matchAll(/^data: (\{.*"usage":\{.*)$/gm)].at(-1)?.[1] ?? "";
  const { usage } = JSON.parse(counts);
  if (!usage.input_tokens) return usage;
  return {
    prompt_tokens: usage.input_tokens,
    completion_tokens: usage.output_tokens,
    total_tokens: usage.input_tokens + usage.output_tokens,
  };
}

const reasonsIn = (pieces: Chunk[]) =>
  pieces.map((piece) => piece.choices[0]?.finish_reason).filter(Boolean);

describe.each([
  { name: "openai", provider: openai },
  { name: "gemini", provider: openai },
  { name: "claude", provider: claude },
])("a real reply from $name", ({ name, provider }) => {
  test("an answer in one piece, with the provider's own token counts", async () => {
    const recorded = await recording(`${name}/answer`);
    replyWith(recorded);
    const { message, finish_reason, usage } = await wholeAnswer(provider);

    expect(message).toEqual({
      role: "assistant",
      content: expect.stringMatching(counting),
      refusal: null,
    });
    expect(finish_reason).toBe("stop");
    expect(usage).toEqual(countsIn(recorded));
  });

  test("a streamed answer, with the token counts once and at the end", async () => {
    const recorded = await recording(`${name}/answer`);
    replyWith(recorded);
    const pieces = await allPieces(provider);

    expect(pieces.map((piece) => piece.choices[0]?.delta.content ?? "").join("")).toMatch(counting);
    expect(reasonsIn(pieces)).toEqual(["stop"]);
    // OpenAI's Python library adds up what it gets. Twice would become "assistantassistant".
    const roles = pieces.map((piece) => piece.choices[0]?.delta.role);
    expect(roles).toEqual(["assistant", ...roles.slice(1).map(() => undefined)]);

    expect(pieces.at(-1)).toEqual({ choices: [], usage: countsIn(recorded) });
    for (const piece of pieces.slice(0, -1)) expect(piece).not.toHaveProperty("usage");
  });

  test("two tool calls in one piece", async () => {
    replyWith(await recording(`${name}/two-tools`));
    const { message, finish_reason } = await wholeAnswer(provider);

    expect(finish_reason).toBe("tool_calls");
    // Claude likes to say what it is about to do. The others say nothing, which is null and not "".
    expect(message?.content).not.toBe("");
    expect(message?.tool_calls).toEqual(
      ["get_weather", "get_time"].map((name) => ({
        id: expect.stringMatching(/\S/),
        type: "function",
        function: { name, arguments: expect.stringMatching(/"Mumbai"/) },
      })),
    );
  });

  test("two streamed tool calls stay apart", async () => {
    replyWith(await recording(`${name}/two-tools`));
    const pieces = await allPieces(provider);
    const calls = joinCalls(pieces);

    expect(reasonsIn(pieces)).toEqual(["tool_calls"]);
    expect(calls.map((call) => call.name)).toEqual(["get_weather", "get_time"]);
    expect(new Set(calls.map((call) => call.id)).size).toBe(2);
    for (const call of calls) expect(JSON.parse(call.arguments)).toEqual({ city: "Mumbai" });
  });

  test("two tool calls become one when the caller asked for one at a time", async () => {
    const oneAtATime = { parallel_tool_calls: false };
    replyWith(await recording(`${name}/two-tools`));
    const { message } = await wholeAnswer(provider, oneAtATime);
    replyWith(await recording(`${name}/two-tools`));
    const streamed = joinCalls(await allPieces(provider, oneAtATime));

    expect(message?.tool_calls?.map((call) => call.function.name)).toEqual(["get_weather"]);
    expect(streamed.map((call) => call.name)).toEqual(["get_weather"]);
  });

  test.each(["answer", "two-tools"])("the meter runs while it arrives: %s", async (reply) => {
    const recorded = await recording(`${name}/${reply}`);
    const events = recorded.split(/(?<=\n\n)/);
    /** Breaks off after so many events. */
    const measure = async (count: number, status = 200) => {
      const meter = newMeter();
      replyWith(events.slice(0, count).join(""), status);
      await Array.fromAsync(stream(provider, request(), limits, meter)).catch(() => {});
      return meter;
    };
    const received: number[] = [];
    for (const count of events.keys()) received.push((await measure(count)).received);

    expect(received).toEqual(received.toSorted((a, b) => a - b));
    expect(new Set(received).size).toBeGreaterThan(2);
    expect(await measure(events.length / 2)).toMatchObject({ accepted: true, complete: false });
    expect(await measure(events.length)).toMatchObject({
      ...{ accepted: true, complete: true, counts: countsIn(recorded) },
      received: received.at(-1),
    });
    expect(await measure(events.length, 500)).toEqual(newMeter());
  });

  test("its opinion that the request is wrong reaches the caller", async () => {
    replyWith(await recording(`${name}/wrong-request`), 400);
    const error = await wholeAnswer(provider).catch((error) => error);

    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 400, message: expect.stringContaining("banana") });
    // Gemini puts the number 400 here, where clients expect text.
    expect(error.code).toBeNull();
  });

  test("a wrong key is our fault, not the caller's", async () => {
    replyWith(await recording(`${name}/wrong-key`), name === "gemini" ? 400 : 401);

    const error = await wholeAnswer(provider).catch((error) => error);
    expect(error).toBeInstanceOf(ProviderError);
    expect(error.message).toMatch(/refused our key|status 401/);
  });
});

test.each([
  {
    provider: openai,
    address: "http://provider/v1/chat/completions",
    headers: { authorization: "Bearer secret" },
  },
  {
    provider: claude,
    address: "http://provider/v1/messages",
    headers: { "x-api-key": "secret", "anthropic-version": "2026-10-21" },
  },
])("our key goes to $address in the header it expects", async ({ provider, address, headers }) => {
  replyWith("", 500);
  await wholeAnswer(provider).catch(() => {});

  expect(fetch).toHaveBeenCalledExactlyOnceWith(
    address,
    expect.objectContaining({ headers: { ...headers, "content-type": "application/json" } }),
  );
});

/** The messages as this provider gets them. */
async function sentTo(name: string, messages: object[]) {
  replyWith(await recording("openai/answer"));
  await join(stream({ ...openai, name }, request({ messages }), limits, newMeter()));
  return JSON.parse(String(vi.mocked(fetch).mock.lastCall?.[1]?.body)).messages;
}

describe("instructions in several messages", () => {
  const [question, answer] = [
    { role: "user", content: "hello" },
    { role: "assistant", content: "hi" },
  ];
  const messages = [
    { role: "system", content: "Be brief" },
    { role: "system", content: " " },
    ...[question, answer],
    { role: "developer", content: [{ type: "text", text: "Speak Hindi" }] },
    question,
  ];

  test("become one for Gemini, which would only read the last", async () => {
    expect(await sentTo("gemini", messages)).toEqual([
      { role: "system", content: "Be brief\n\nSpeak Hindi" },
      ...[question, answer, question],
    ]);
  });

  test("go to OpenAI as they are", async () => {
    expect(await sentTo("openai", messages)).toEqual(messages);
  });

  test("leave nothing behind when they are blank", async () => {
    expect(await sentTo("gemini", [{ role: "system", content: " " }, question])).toEqual([
      question,
    ]);
  });
});

describe("a tool call in the conversation", () => {
  const messages = [
    { role: "user", content: "Is it raining?" },
    {
      role: "assistant",
      content: null,
      tool_calls: [{ id: "1", type: "function", function: { name: "look", arguments: "{}" } }],
    },
    { role: "tool", tool_call_id: "1", content: "yes" },
  ];

  test("carries the signature that Gemini insists on", async () => {
    const [question, call, result] = await sentTo("gemini", messages);

    expect(call.tool_calls).toEqual([
      {
        ...messages[1]?.tool_calls?.[0],
        extra_content: { google: { thought_signature: "skip_thought_signature_validator" } },
      },
    ]);
    expect([question, result]).toEqual([messages[0], messages[2]]);
  });

  test("goes to OpenAI as it is", async () => {
    expect(await sentTo("openai", messages)).toEqual(messages);
  });
});

describe("replies we know of but can't cause", () => {
  const reply = (finish_reason: string, message: object = {}) =>
    `data: ${JSON.stringify({
      choices: [{ index: 0, delta: { role: "assistant", ...message }, finish_reason }],
    })}\n\n`;

  test("Gemini adds the cause to a reply that its filter stopped", async () => {
    replyWith(reply("content_filter: RECITATION", { content: "It was the" }));

    expect(await wholeAnswer(openai)).toMatchObject({ finish_reason: "content_filter" });
  });

  test("Gemini broke its own tool call, so there is no answer", async () => {
    replyWith(reply("function_call_filter: MALFORMED_FUNCTION_CALL"));

    await expect(wholeAnswer(openai)).rejects.toThrow(ProviderError);
  });

  test.each([
    // Gemini's other wording for a wrong key.
    '[{"error":{"code":400,"message":"Invalid Auth key.","status":"X"}}]',
    // Claude, once we have spent all we may.
    '{"type":"error","error":{"type":"invalid_request_error","message":"You have reached your specified API usage limits. You will regain access on 2027-01-01 at 00:00 UTC."}}',
    '{"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API."}}',
  ])("a 400 that is our fault, not the caller's: %s", async (body) => {
    replyWith(body, 400);

    await expect(wholeAnswer(openai)).rejects.toThrow("fake refused our key, or has no credit");
  });

  test("Claude is overloaded in the middle of its answer", async () => {
    const start = '{"type":"content_block_delta","delta":{"type":"text_delta","text":"It was"}}';
    const error = '{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}';
    replyWith(`event: x\ndata: ${start}\n\nevent: error\ndata: ${error}\n\n`);

    await expect(wholeAnswer(claude)).rejects.toThrow("fake broke off with overloaded_error");
  });

  test("Claude ends for a reason we don't know, so we can't trust the answer", async () => {
    replyWith('data: {"type":"message_delta","delta":{"stop_reason":"something_new"}}\n\n');

    await expect(wholeAnswer(claude)).rejects.toThrow("fake sent a reply we can't read");
  });
});
