import { describe, expect, test } from "vitest";
import { ask, chaos, chat, createTeam, findTrace, http, system, user } from "./client.ts";
import { bothWays, providers, weatherTool } from "./scenarios.ts";

// A model never writes the same poem twice, so an identical reply must be a saved one. That proves
// more than our own header, which only says so.
const poem = "Write a four-line poem about mangoes in the rain.";

describe("the same answer is served again", () => {
  test("for the same question", async () => {
    const key = await createTeam();

    expect((await ask(key, poem)).text).toBe((await ask(key, poem)).text);
  });

  test("for the same question in other words", async () => {
    // A busy gateway doesn't wait long for this and asks the model, which is no mistake. So it gets
    // three tries, each with a team that has asked nothing yet.
    for (let tries = 1; ; tries++) {
      const key = await createTeam();
      const first = await ask(key, "In one sentence: how do I cancel my order?");
      const second = await ask(key, "In one sentence: what's the way to cancel my order?");
      if (second.text !== first.text && tries < 3) continue;
      expect(second.text).toBe(first.text);
      return;
    }
  });

  test("as a stream, if the caller wants one", async () => {
    const key = await createTeam();
    const first = await ask(key, poem);
    const second = await ask(key, { messages: [user(poem)], stream: true });

    expect(second.text).toBe(first.text);
  });
});

describe.each(bothWays)("a caller can see where an answer comes from, $way", ({ stream }) => {
  test("in the header and in the trace, which has no cost", async () => {
    const key = await createTeam();
    const request = { messages: [user(poem)], stream };
    const [first, second] = [await look(key, request), await look(key, request)];

    expect(first).toMatchObject({ header: "miss", trace: { cache: "miss" } });
    expect(first.trace.cost_inr).toBeGreaterThan(0);
    expect(second).toMatchObject({
      header: "hit",
      trace: { cache: "exact", cost_inr: 0, attempts: [], status: 200 },
    });
    // What the answer once took, so that a caller's own statistics still make sense.
    for (const count of ["model", "prompt_tokens", "completion_tokens"]) {
      expect(second.trace[count]).toBe(first.trace[count]);
    }
  });
});

test("the hit rate counts hits and misses, but no request that skipped the cache", async () => {
  const key = await createTeam();
  const usage = async () => {
    const response = await http("/api/usage", { headers: { authorization: `Bearer ${key}` } });
    return response.json();
  };
  expect((await usage()).cache).toEqual({ hits: 0, misses: 0, hit_rate: null });

  const first = await look(key, poem);
  await look(key, poem);
  await look(key, poem, skip);
  const { cache, spent_inr } = await usage();
  expect(cache).toEqual({ hits: 1, misses: 1, hit_rate: 0.5 });
  expect(spent_inr).toBeGreaterThanOrEqual(first.trace.cost_inr);
});

describe("the cache is left out", () => {
  test("if the caller says so", async () => {
    const key = await createTeam();
    const first = await ask(key, poem);
    const second = await look(key, poem, skip);

    expect(second).toMatchObject({ header: "skip", trace: { cache: "skip" } });
    expect(second.text).not.toBe(first.text);
    expect(second.trace.cost_inr).toBeGreaterThan(0);
  });

  test("if a provider should fail, because its stand-in has to answer", async () => {
    const key = await createTeam();
    const [name = ""] = await providers();
    await ask(key, poem);
    const { header, trace } = await look(key, poem, chaos(name));

    expect(header).toBe("skip");
    expect(trace.attempts.length).toBeGreaterThan(0);
  });

  test("if there are tools", async () => {
    const key = await createTeam();
    const request = { messages: [user("Say hello.")], tools: [weatherTool], tool_choice: "none" };
    await look(key, request);

    expect((await look(key, request)).header).toBe("skip");
  });
});

const skip = { "x-tomato-cache": "skip" };

/** Sends a request, and returns all that there is to see of the cache. */
async function look(key: string, params: Parameters<typeof chat>[1], headers = {}) {
  const response = await chat(key, params, headers);
  const body = await response.text();
  expect(response.status, body).toBe(200);
  const text = body.startsWith("{") ? JSON.parse(body).choices[0].message.content : undefined;
  const trace = await findTrace(key, response.headers.get("x-request-id") ?? "");
  return { header: response.headers.get("x-tomato-cache"), text, trace };
}

test("another team never gets the saved answer", async () => {
  const first = await ask(await createTeam(), poem);
  const second = await ask(await createTeam(), poem);

  expect(second.text).not.toBe(first.text);
});

const longStory = "The rider was late and the food was cold when it arrived. ".repeat(60);

// Each pair is close in meaning but needs a different answer. Nothing is added to the questions,
// because a cache may be more careful with a text that isn't just a question.
test.each([
  ["What is the status of order TOM-1042?", "What is the status of order TOM-1043?"],
  ["Can I cancel after dispatch?", "Can I cancel before dispatch?"],
  ["Is this dish vegetarian?", "Is this dish not vegetarian?"],
  ["What are the refund rules for Gold members?", "What are the refund rules for Silver members?"],
  ["Do you deliver in Mumbai?", "Do you deliver in Delhi?"],
  ["Is a refund of ₹500 allowed?", "Is a refund of ₹5000 allowed?"],
  ["Are you open on 25 December?", "Are you open on 26 December?"],
  [`${longStory} Can I get a refund?`, `${longStory} Can I get a new rider?`],
])("doesn't confuse close questions: %#", async (first, second) => {
  const key = await createTeam();
  const [one, other] = [await ask(key, first), await ask(key, second)];

  expect(other.text).not.toBe(one.text);
});

test("a different system prompt gets its own answer", async () => {
  const key = await createTeam();
  for (const ending of ["namaste", "dhanyavaad"]) {
    const { text } = await ask(key, {
      messages: [system(`End every reply with the word "${ending}".`), user("Do you deliver?")],
    });
    expect(text.toLowerCase()).toContain(ending);
  }
});

test("a different conversation gets its own answer", async () => {
  const key = await createTeam();
  for (const dish of ["biryani", "dosa"]) {
    const { text } = await ask(key, {
      messages: [
        user(`I ordered ${dish}.`),
        { role: "assistant", content: "Noted." },
        user("What did I order?"),
      ],
    });
    expect(text.toLowerCase()).toContain(dish);
  }
});

test("customers don't look alike once their phone numbers are redacted", async () => {
  const key = await createTeam();
  const poemFor = (phone: string) =>
    ask(key, `Write a four-line poem for the customer whose phone number is ${phone}.`);

  expect((await poemFor("98765 43210")).text).not.toBe((await poemFor("91234 56789")).text);
});
