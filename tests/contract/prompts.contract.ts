import { describe, expect, test } from "vitest";
import {
  ask,
  chat,
  codeWord,
  createTeam,
  expectError,
  expectOk,
  findTrace,
  http,
  post,
  system,
  user,
} from "./client.ts";
import { bothWays } from "./scenarios.ts";

const name = "support-chat";

/** A team with a prompt that has these versions, of which the first is live. */
async function setUp(...texts: string[]) {
  const key = await createTeam();
  const headers = { authorization: `Bearer ${key}` };
  const save = async (text: string) =>
    expectOk(await post(`/api/prompts/${name}/versions`, { text }, headers));
  const promote = async (version: number, by = "Asha") =>
    expectOk(await post(`/api/prompts/${name}/promotions`, { version, by }, headers));
  const read = async () => (await http(`/api/prompts/${name}`, { headers })).json();

  for (const text of texts) await save(text);
  await promote(1);
  return { key, headers, save, promote, read };
}

/** Instructions that a real model follows to the letter. */
const say = (text: string) =>
  `Answer every message with the following text and nothing else: ${text}`;

const hello = [user("Hello")];

test.each(bothWays)(
  "a promotion changes the very next answer, and so does going back, $way",
  async ({ stream }) => {
    const [one, two] = [codeWord(), codeWord()];
    const { key, promote } = await setUp(say(one), say(two));
    // The same question each time, so a saved answer of the other version would show as well.
    const answer = async () =>
      (await ask(key, { messages: hello, prompt: { name }, stream })).text.toLowerCase();

    expect(await answer()).toContain(one);
    await promote(2);
    const next = await answer();
    expect(next).toContain(two);
    expect(next).not.toContain(one);
    await promote(1);
    expect(await answer()).toContain(one);
  },
);

test("a version can be tried before it is live, and the trace says which one was used", async () => {
  const [one, two] = [codeWord(), codeWord()];
  const { key } = await setUp(say(one), say(two));

  for (const [version, used, word] of [
    [undefined, 1, one],
    [2, 2, two],
  ] as const) {
    const response = await chat(key, { messages: hello, prompt: { name, version } });
    await expectOk(response);
    expect((await response.text()).toLowerCase()).toContain(word);
    const trace = await findTrace(key, response.headers.get("x-request-id") ?? "");
    expect(trace).toMatchObject({ prompt: name, prompt_version: used });
  }
});

test.each(bothWays)("the caller's own instructions count as well, $way", async ({ stream }) => {
  const [one, two] = [codeWord(), codeWord()];
  const { key } = await setUp(`The customer's nickname is ${one}.`);
  const messages = [
    system(`The driver's nickname is ${two}.`),
    user("What are the nicknames of the customer and the driver?"),
  ];
  const { text } = await ask(key, { messages, prompt: { name }, stream });

  expect(text.toLowerCase()).toContain(one);
  expect(text.toLowerCase()).toContain(two);
});

describe("a variable", () => {
  test("gets its value from the request", async () => {
    const { key } = await setUp(say("{{word}}"));
    const word = codeWord();
    const { text } = await ask(key, {
      messages: hello,
      prompt: { name, variables: { word, unused: "x" } },
    });

    expect(text.toLowerCase()).toContain(word);
  });

  test("without a value gives an error that names it", async () => {
    const { key } = await setUp("Greet {{customer_name}} from {{city}}.");
    const prompt = { name, variables: { city: "Pune" } };
    const error = await expectError(await chat(key, { messages: hello, prompt }), 400);

    expect(error).toMatchObject({
      code: "prompt_variable_missing",
      param: "prompt.variables.customer_name",
      message: expect.stringContaining("customer_name"),
    });
  });

  test("is plain text, also when its value looks like another variable", async () => {
    const [other, secret] = [codeWord(), codeWord()];
    const { key } = await setUp(say("{{word}}"));
    const variables = { word: `{{${other}}}`, [other]: secret };
    const { text } = await ask(key, { messages: hello, prompt: { name, variables } });

    expect(text.toLowerCase()).toContain(other);
    expect(text.toLowerCase()).not.toContain(secret);
  });

  test("never brings personal data to the model", async () => {
    const word = codeWord();
    const { key } = await setUp("Customer nickname: {{nickname}}. Customer phone: +91 {{phone}}.");
    const { text } = await ask(key, {
      messages: [user("What are the customer's nickname and phone number?")],
      prompt: { name, variables: { nickname: word, phone: "98765 43210" } },
    });

    expect(text.toLowerCase()).toContain(word);
    expect(text.replace(/[\s-]/g, "")).not.toContain("9876543210");
  });
});

test("a saved version can't be changed", async () => {
  const { headers, read } = await setUp("one");
  const body = JSON.stringify({ text: "two" });
  for (const method of ["PUT", "PATCH", "DELETE"]) {
    const path = `/api/prompts/${name}/versions/1`;
    const response = await http(path, {
      ...{ method, body, headers: { ...headers, "content-type": "application/json" } },
    });
    expect(response.status).toBe(404);
  }

  expect((await read()).versions).toMatchObject([{ version: 1, text: "one" }]);
});

test("the history shows who made which version live, and when", async () => {
  const { promote, read } = await setUp("one", "two");
  await promote(2, "Ravi");
  const { live, promotions } = await read();

  expect(live).toBe(2);
  expect(promotions).toMatchObject([
    { version: 2, by: "Ravi" },
    { version: 1, by: "Asha" },
  ]);
  for (const { at } of promotions) {
    expect(Math.abs(Date.now() - Date.parse(at))).toBeLessThan(5 * 60_000);
  }
});

test("a prompt belongs to one team", async () => {
  const { headers } = await setUp("one");
  const other = await createTeam();
  const prompt = { name };

  expect((await http(`/api/prompts/${name}`, { headers })).status).toBe(200);
  const theirs = { authorization: `Bearer ${other}` };
  expect((await http(`/api/prompts/${name}`, { headers: theirs })).status).toBe(404);
  const error = await expectError(await chat(other, { messages: hello, prompt }), 400);
  expect(error.code).toBe("prompt_not_found");
});
