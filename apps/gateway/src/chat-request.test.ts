import { expect, test } from "vitest";
import { chatRequest } from "./chat-request.ts";

const messages = [{ role: "user", content: "hello" }];

/** What would be sent on, as JSON, so that a field without a value is gone. */
function parse(fields: object) {
  return JSON.parse(JSON.stringify(chatRequest.parse({ model: "auto", messages, ...fields })));
}

function messageParsed(message: object) {
  return parse({ messages: [message, ...messages] }).messages[0];
}

function problem(fields: object) {
  const { error } = chatRequest.safeParse({ model: "auto", messages, ...fields });
  return error?.issues[0];
}

test.each([
  [{ metadata: { feature: "refunds" }, from_the_future: true }],
  // Known, but at least one provider fails on each.
  [{ seed: 7, presence_penalty: 0.5, frequency_penalty: 0 }],
])("%j is dropped, because a provider may refuse it", (extras) => {
  expect(parse(extras)).toEqual({ model: "auto", messages });
});

test("a user can be named, and a strange name is no reason to refuse", () => {
  expect(parse({ user: "customer-42" }).user).toBe("customer-42");
  for (const user of [42, null, ["a"]]) expect(parse({ user }).user).toBeUndefined();
});

test("null means the same as a missing field", () => {
  const nulls = Object.fromEntries(
    [
      ["stream", "stream_options", "max_tokens", "max_completion_tokens", "temperature", "top_p"],
      ["stop", "n", "tools", "tool_choice", "parallel_tool_calls", "response_format"],
    ]
      .flat()
      .map((name) => [name, null]),
  );

  expect(parse(nulls)).toEqual({ model: "auto", messages });
});

test("zero is a value", () => {
  expect(parse({ temperature: 0, top_p: 0 })).toMatchObject({ temperature: 0, top_p: 0 });
});

test.each([
  [{ max_tokens: 20 }],
  [{ max_completion_tokens: 20 }],
  [{ max_tokens: 20, max_completion_tokens: null }],
  [{ max_tokens: 500, max_completion_tokens: 20 }],
])("%j becomes one limit under its current name", (limits) => {
  expect(parse(limits)).toEqual({ model: "auto", messages, max_completion_tokens: 20 });
});

test("instructions without a question become the question, because some providers insist on one", () => {
  const [first, last] = [
    { role: "system", content: "Be brief" },
    { role: "developer", content: "Say hello" },
  ];

  expect(parse({ messages: [first, last] }).messages).toEqual([
    first,
    { role: "user", content: "Say hello" },
  ]);
  expect(parse({ messages: [first, messages[0], last] }).messages).toEqual([
    first,
    messages[0],
    last,
  ]);
});

test("an empty list of tools means no tools", () => {
  expect(parse({ tools: [] })).toEqual({ model: "auto", messages });
});

test("a tool's JSON schema is passed on untouched", () => {
  const parameters = {
    type: "object",
    properties: { city: { type: "string", default: null, "x-note": [] } },
    additionalProperties: false,
  };
  const tools = [{ type: "function", function: { name: "f", strict: true, parameters } }];

  expect(parse({ tools }).tools).toEqual(tools);
});

test("a reply can be sent back as history, just as the official libraries return it", () => {
  const call = { id: "c", type: "function", function: { name: "f", arguments: "{}" } };
  // Python's model_dump() writes a null for everything that isn't there.
  const extras = { refusal: null, audio: null, function_call: null, annotations: [] };

  expect(messageParsed({ role: "assistant", content: "hi", tool_calls: null, ...extras })).toEqual({
    role: "assistant",
    content: "hi",
  });
  expect(
    messageParsed({ role: "assistant", content: null, tool_calls: [call], ...extras }),
  ).toEqual({ role: "assistant", content: null, tool_calls: [call] });
});

test.each([
  ["system", "text"],
  ["developer", "text"],
  ["user", ""],
  ["user", [{ type: "text", text: "a part" }]],
  ["assistant", [{ type: "text", text: "a part" }]],
])("accepts a %s message with the content %j", (role, content) => {
  expect(messageParsed({ role, content })).toEqual({ role, content });
});

test.each<[string, object, string]>([
  ["no model", { model: undefined }, "model"],
  ["an empty model", { model: "" }, "model"],
  ["no messages", { messages: undefined }, "messages"],
  ["an empty list of messages", { messages: [] }, "messages"],
  ["an unknown role", { messages: [{ role: "wizard", content: "a" }] }, "messages.0.role"],
  ["a user message without content", { messages: [{ role: "user" }] }, "messages.0.content"],
  [
    "an assistant message with nothing in it",
    { messages: [{ role: "assistant", content: null, tool_calls: [] }] },
    "messages.0",
  ],
  [
    "a tool result that doesn't say which call it answers",
    { messages: [{ role: "tool", content: "a" }] },
    "messages.0.tool_call_id",
  ],
  [
    // We can't remove personal data from a picture, so it must not get through unnoticed.
    "an image",
    {
      messages: [
        { role: "user", content: [{ type: "image_url", image_url: { url: "https://x.y/z.png" } }] },
      ],
    },
    "messages.0.content",
  ],
  ["tool arguments that aren't text", withArguments({ city: "Mumbai" }), "arguments"],
  ["more than one answer", { n: 2 }, "n"],
  ["a token limit of zero", { max_tokens: 0 }, "max_tokens"],
  ["a temperature above 2", { temperature: 2.1 }, "temperature"],
  ["text where a yes or no belongs", { stream: "true" }, "stream"],
])("refuses %s, and says where", (_name, fields, path) => {
  const issue = problem(fields);

  expect(issue?.path.join(".")).toContain(path);
  expect(issue?.message).not.toBe("Invalid input");
});

function withArguments(args: unknown) {
  const call = { id: "c", type: "function", function: { name: "f", arguments: args } };
  return { messages: [{ role: "assistant", content: null, tool_calls: [call] }] };
}
