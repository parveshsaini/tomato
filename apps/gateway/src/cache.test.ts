import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { json } from "node:stream/consumers";
import { setTimeout as sleep } from "node:timers/promises";
import { connect, createTeam, type Database, findTeam, type Team } from "@tomato/db";
import { createTestDatabase } from "@tomato/db/testing";
import { createMockProvider } from "@tomato/mock-provider";
import type { Trace } from "@tomato/shared/trace-queue";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { openCache, readKey } from "./cache.ts";
import { chatRequest } from "./chat-request.ts";
import type { Cost } from "./limits.ts";
import { fakeProviders } from "./providers.ts";
import { chooseProviders, createSpeeds } from "./routing.ts";
import { createGateway } from "./server.ts";

const user = (content: unknown) => ({ role: "user", content });
const providers = fakeProviders("http://nobody", "key");

describe("who may use the cache", () => {
  const base = {
    model: "auto",
    messages: [{ role: "system", content: "Be kind." }, user("Do you deliver?")],
  };
  type Extra = { header?: string; chaos?: string[]; policy?: "fastest" };

  function keyOf(fields: object = {}, { header, chaos = [], policy }: Extra = {}) {
    const request = chatRequest.parse({ ...base, ...fields });
    const routes = new Map(policy && [["default", policy] as const]);
    const team = { routes, abTests: new Map() };
    const { route, line } = chooseProviders(request.model, team, providers, createSpeeds());
    return readKey(request, { route, line, chaos: new Set(chaos) }, header);
  }

  test.each<[string, object]>([
    ["asks for a stream", { stream: true, stream_options: { include_usage: true } }],
    [
      "sends its question in parts",
      { messages: [base.messages[0], user([{ type: "text", text: "Do you deliver?" }])] },
    ],
    ["sends another name that we don't know", { model: "banana" }],
    ["sends a field that no provider gets", { seed: 1 }],
  ])("the same answer fits one who %s", (_, fields) => {
    expect(keyOf()).toBeDefined();
    expect(keyOf(fields)).toEqual(keyOf());
  });

  test.each<[string, object, Extra?]>([
    [
      "instructions",
      { messages: [{ role: "system", content: "Be rude." }, user("Do you deliver?")] },
    ],
    ["no instructions", { messages: [user("Do you deliver?")] }],
    [
      "who gives them",
      { messages: [{ role: "developer", content: "Be kind." }, user("Do you deliver?")] },
    ],
    ["an earlier message", { messages: [user("Hi"), ...base.messages] }],
    ["a model by name", { model: "mock-gpt-6-luna" }],
    ["a policy", {}, { policy: "fastest" }],
    ["temperature", { temperature: 0 }],
    ["a token limit", { max_tokens: 20 }],
    ["a stop word", { stop: "." }],
    ["JSON", { response_format: { type: "json_object" } }],
  ])("not one with another context: %s", (_, fields, extra) => {
    const key = keyOf(fields, extra);

    expect(key?.question).toBe("Do you deliver?");
    expect(key?.context).not.toBe(keyOf()?.context);
  });

  const call = { id: "c", type: "function", function: { name: "f", arguments: "{}" } };
  test.each<[string, object, Extra?]>([
    ["asks to skip it", {}, { header: "skip" }],
    ["asks to skip it in capitals", {}, { header: "Skip" }],
    ["lets a provider fail", {}, { chaos: ["openai"] }],
    ["offers tools", { tools: [{ type: "function", function: { name: "f" } }] }],
    [
      "used a tool",
      {
        messages: [
          user("Hi"),
          { role: "assistant", tool_calls: [call] },
          { role: "tool", tool_call_id: "c", content: "{}" },
          user("Thanks?"),
        ],
      },
    ],
    ["wants variety", { temperature: 1.1 }],
    ["had a phone number removed", { messages: [user("Is [PHONE] registered?")] }],
    ["had one removed earlier", { messages: [user("I am [EMAIL]"), user("Am I registered?")] }],
    [
      "had one removed from the instructions",
      { messages: [{ role: "system", content: "Call [AADHAAR]" }, user("Hi")] },
    ],
  ])("nobody who %s", (_, fields, extra) => {
    expect(keyOf(fields, extra)).toBeUndefined();
  });

  test.each([undefined, null, 0, 0.7, 1])("temperature %j is fine", (temperature) => {
    expect(keyOf({ temperature })).toBeDefined();
  });
});

// At the same time, because the fake LLM takes a moment for each word.
describe.concurrent("in the gateway", () => {
  let database: Awaited<ReturnType<typeof createTestDatabase>>;
  let mockUrl: string;
  let embedderUrl: string;
  /** One for each test, by its name in the address. */
  const embedders = new Map<string, Embedder>();
  const cleanUps: (() => unknown)[] = [];
  const traces: Trace[] = [];
  const bills = new Map<string, Cost[]>();

  /** What the embedder does. By default, all questions are alike and mean the same. */
  type Embedder = (path: string, body: Record<string, string>) => unknown;
  const alike: Embedder = (path) => (path === "/embed" ? { vector: towards(0) } : { agreement: 1 });

  /** Points in a direction, in degrees. The similarity of two is the cosine of the angle between. */
  function towards(degrees: number) {
    const angle = (degrees * Math.PI) / 180;
    return [Math.cos(angle), Math.sin(angle), ...Array<number>(382).fill(0)];
  }

  async function listen(server: ReturnType<typeof createServer>) {
    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    cleanUps.push(() => {
      server.close();
      server.closeAllConnections();
    });
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  beforeAll(async () => {
    database = await createTestDatabase();
    mockUrl = `${await listen(createMockProvider("key"))}/v1`;
    embedderUrl = await listen(
      createServer(async (request, response) => {
        try {
          const [, name = "", path] = request.url?.split("/") ?? [];
          const reply = await embedders.get(name)?.(`/${path}`, (await json(request)) as never);
          response.end(JSON.stringify(reply));
        } catch {
          response.writeHead(500).end();
        }
      }),
    );
  });
  afterAll(async () => {
    for (const cleanUp of cleanUps.reverse()) await cleanUp();
    await database.drop();
  });
  type Options = {
    db?: Database;
    url?: string;
    settings?: Parameters<typeof createTeam>[1];
    embed?: Embedder;
    /** Milliseconds for each step. Short only where a test wants to run out of it. */
    patience?: number;
  };

  /** A gateway and a team of its own. Returns a function that sends a request and reads it all. */
  async function setUp(options: Options = {}) {
    const { db = database.db, url, settings = {}, embed = alike, patience = 5000 } = options;
    const name = randomUUID();
    /** What the embedder was asked. */
    const asked: { path: string; body: object }[] = [];
    embedders.set(name, (path, body) => {
      asked.push({ path, body });
      return embed(path, body);
    });
    const log: string[] = [];
    const cache = openCache({
      ...{ db, embedderUrl: url ?? `${embedderUrl}/${name}` },
      log: (line) => void log.push(line),
      timeLimits: { find: patience, embed: patience, compare: patience },
    });
    const app = createGateway({
      ...{ db: database.db, cache, usdToInr: 93, providers: fakeProviders(mockUrl, "key") },
      traces: { add: (trace) => void traces.push(trace) },
      breakers: { choose: async () => ({ place: 0, halfOpen: false }), report: () => {} },
      limits: { admit: async (id) => async (costs) => void bills.set(id, costs) },
    });
    cleanUps.push(() => app.close());
    const address = await app.listen({ port: 0, host: "127.0.0.1" });
    const key = await createTeam(database.db, settings);

    const send = async (
      question: string | object,
      headers: Record<string, string> = {},
      apiKey = key,
    ) => {
      const fields = typeof question === "string" ? { messages: [user(question)] } : question;
      const response = await fetch(`${address}/v1/chat/completions`, {
        method: "POST",
        headers: { authorization: `Bearer ${apiKey}`, ...headers },
        body: JSON.stringify({ model: "auto", ...fields }),
      });
      const body = await response.text();
      const id = response.headers.get("x-request-id") ?? "";
      const trace = await vi.waitFor(() => {
        const found = traces.find((one) => one.id === id);
        if (!found) throw new Error("No trace yet");
        return found;
      });
      const pieces = body.startsWith("data: ")
        ? body.split("\n\n").flatMap((event) => event.match(/^data: (\{.*)/)?.[1] ?? [])
        : [];
      const text = pieces.length
        ? pieces.map((piece) => JSON.parse(piece).choices?.[0]?.delta.content ?? "").join("")
        : JSON.parse(body).choices?.[0].message.content;
      const cache = response.headers.get("x-tomato-cache");
      return { status: response.status, body, text, cache, trace, costs: bills.get(id) };
    };
    return { send, asked, log };
  }

  test("the same question gets the same answer, and costs nothing", async () => {
    const { send, asked } = await setUp();
    const first = await send("Do you deliver?");
    const second = await send("Do you deliver?");

    expect(first).toMatchObject({ cache: "miss", trace: { cache: "miss", provider: "openai" } });
    expect(first.costs).toHaveLength(1);
    expect(second.text).toBe(first.text);
    expect(second).toMatchObject({ cache: "hit", costs: [] });
    const { model, promptTokens, completionTokens } = first.trace;
    expect(second.trace).toMatchObject({ cache: "exact", costMicroInr: 0, model });
    expect(second.trace).toMatchObject({ status: 200, promptTokens, completionTokens });
    expect(second.trace.provider).toBeUndefined();
    const [one, other] = [JSON.parse(first.body), JSON.parse(second.body)];
    expect(other).toEqual({ ...one, id: `chatcmpl-${second.trace.id}`, created: other.created });
    // Word for word, so there was nothing to compare.
    expect(asked.map(({ path }) => path)).toEqual(["/embed"]);
  });

  test.each([
    { saved: false, asked: true },
    { saved: true, asked: false },
    { saved: true, asked: true },
  ])("a stream and a whole answer are the same to it: %j", async ({ saved, asked }) => {
    const { send } = await setUp();
    const messages = [user("Do you deliver?")];
    const first = await send({ messages, stream: saved });
    const include_usage = true;
    const second = await send({ messages, stream: asked, stream_options: { include_usage } });

    expect(first.text).toContain("Do you deliver?");
    expect(second).toMatchObject({ cache: "hit", text: first.text });
    if (!asked) return;
    expect(second.body).toMatch(/"finish_reason":"stop"/);
    expect(second.body).toMatch(/"usage":\{[^}]*"prompt_tokens":3/);
    expect(second.body).toMatch(/data: \[DONE\]\n\n$/);
    expect(second.trace.firstTokenMs).toBeGreaterThanOrEqual(0);
  });

  test("a question in other words gets the same answer", async () => {
    const { send, asked } = await setUp();
    const first = await send("How do I cancel?");
    const second = await send("What's the way to cancel?");

    expect(second).toMatchObject({ cache: "hit", text: first.text, costs: [] });
    expect(second.trace).toMatchObject({ cache: "similar", costMicroInr: 0 });
    expect(asked.at(-1)).toEqual({
      path: "/compare",
      body: { a: "How do I cancel?", b: "What's the way to cancel?" },
    });
  });

  test("never one with other facts, however alike the two look", async () => {
    const { send, asked } = await setUp();
    await send("Can I cancel after dispatch?");

    expect((await send("Can I cancel before dispatch?")).cache).toBe("miss");
    // It isn't even asked.
    expect(asked.map(({ path }) => path)).toEqual(["/embed", "/embed"]);
    // This finds the second question, although the first is just as close.
    const other = await send("Is it possible to cancel before dispatch?");
    expect(other.text).toContain("Can I cancel before");
  });

  test.each([
    [0.9, "hit"],
    [0.89, "miss"],
  ])("the second model has the last word: %d is a %s", async (agreement, expected) => {
    const { send } = await setUp({
      embed: (path, body) => (path === "/compare" ? { agreement } : alike(path, body)),
    });
    await send("How do I cancel?");

    expect((await send("What's the way to cancel?")).cache).toBe(expected);
  });

  test.each([
    [undefined, "miss"],
    [0.4, "hit"],
  ])(
    "a team's threshold decides what is compared: %j is a %s",
    async (cacheThreshold, expected) => {
      const { send } = await setUp({
        settings: { cacheThreshold },
        // The cosine of 60 degrees is 0.5, and a new team has 0.8.
        embed: (path, { text }) =>
          path === "/embed"
            ? { vector: towards(text?.startsWith("What") ? 60 : 0) }
            : { agreement: 1 },
      });
      await send("How do I cancel?");

      expect((await send("What's the way to cancel?")).cache).toBe(expected);
    },
  );

  test.each([
    [
      "a long text",
      `${"The rider was late. ".repeat(20)}What now?`,
      `${"The rider was late. ".repeat(20)}Why?`,
    ],
    ["an instruction", "Translate our refund policy.", "Summarise our refund policy."],
  ])("%s only matches word for word", async (_, first, second) => {
    const { send, asked } = await setUp();
    await send(first);

    expect((await send(second)).cache).toBe("miss");
    expect((await send(first)).cache).toBe("hit");
    expect(asked).toEqual([]);
  });

  describe("while an answer is being saved", () => {
    /** The same database, but it takes no new rows before `open` is called. */
    function closedDatabase() {
      let open = () => {};
      const opened = new Promise<void>((resolve) => {
        open = resolve;
      });
      const insert = (table: never) => ({
        values: (row: never) => ({
          onConflictDoUpdate: async (change: never) => {
            await opened;
            await database.db.insert(table).values(row).onConflictDoUpdate(change);
          },
        }),
      });
      return { db: Object.assign(Object.create(database.db), { insert }) as Database, open };
    }

    test.each([
      ["the same question", "Do you deliver?", "exact"],
      ["one in other words", "Is delivery possible for you?", "similar"],
    ])("%s waits for it", async (_, question, how) => {
      const { db, open } = closedDatabase();
      const { send } = await setUp({ db });
      await send("Do you deliver?");

      const next = send(question);
      setTimeout(open, 200);

      expect((await next).trace.cache).toBe(how);
    });

    test("it doesn't wait for an embedder that hangs", async () => {
      const { send } = await setUp({ embed: () => new Promise(() => {}), patience: 300 });

      expect((await send("Do you deliver?")).cache).toBe("miss");
      expect((await send("Do you deliver?")).trace.cache).toBe("exact");
    });

    test("a late embedding is still saved, if it comes before the answer", async () => {
      let first = true;
      const embed: Embedder = async (path, body) => {
        if (first) {
          first = false;
          await sleep(400);
        }
        return alike(path, body);
      };
      const { send } = await setUp({ embed, patience: 300 });

      // The fake LLM needs 10 ms for each word.
      const rest = "if my food is cold and my order is very late and my rider was rude?";
      expect((await send(`Can I get a refund ${rest}`)).cache).toBe("miss");
      expect((await send(`Is a refund possible ${rest}`)).trace.cache).toBe("similar");
    });

    test("other requests don't", async () => {
      const { db, open } = closedDatabase();
      const { send, log } = await setUp({ db });
      await send("Do you deliver?");

      const { cache } = await send("Write a poem.");

      expect({ cache, log }).toEqual({ cache: "miss", log: [] });
      open();
    });
  });

  test("another team never gets it", async () => {
    const { send } = await setUp();
    await send("Do you deliver?");
    const other = await createTeam(database.db, {});

    expect((await send("Do you deliver?", {}, other)).cache).toBe("miss");
    const reworded = await send(
      "Is it possible that you deliver?",
      {},
      await createTeam(database.db, {}),
    );
    expect(reworded.cache).toBe("miss");
    expect((await send("Do you deliver?")).cache).toBe("hit");
  });

  test("a caller who skips it neither gets an answer from it nor leaves one there", async () => {
    const { send } = await setUp();
    const skip = { "x-tomato-cache": "skip" };
    const first = await send("Do you deliver?", skip);
    const second = await send("Do you deliver?");
    const third = await send("Do you deliver?", skip);

    expect([first.cache, second.cache, third.cache]).toEqual(["skip", "miss", "skip"]);
    expect(third.trace).toMatchObject({ cache: "skip", provider: "openai" });
    expect(new Set([first.text, second.text, third.text]).size).toBe(3);
  });

  test("a team that keeps answers for no time has no cache", async () => {
    const { send } = await setUp({ settings: { cacheTtlSeconds: 0 } });

    expect((await send("Do you deliver?")).cache).toBe("skip");
    expect((await send("Do you deliver?")).cache).toBe("skip");
  });

  test.each([{ stream: false }, { stream: true }])(
    "being served doesn't keep it longer: %j",
    async (how) => {
      const { send } = await setUp({ settings: { cacheTtlSeconds: 2 } });
      const ask = async () => (await send({ messages: [user("Do you deliver?")], ...how })).cache;
      expect(await ask()).toBe("miss");
      const started = Date.now();

      // It is asked for all the time, and still has to go.
      while (Date.now() - started < 1500) expect(await ask()).toBe("hit");
      await vi.waitFor(async () => expect(await ask()).toBe("miss"), { timeout: 1500 });
    },
  );

  test("an answer expires", async () => {
    const { send } = await setUp({ settings: { cacheTtlSeconds: 1 } });
    await send("Do you deliver?");
    expect((await send("Do you deliver?")).cache).toBe("hit");

    await sleep(1100);
    expect((await send("Do you deliver?")).cache).toBe("miss");
  });

  test.each<[string, object]>([
    ["was cut off", { messages: [user("Do you deliver?")], max_completion_tokens: 2 }],
    [
      "was cut off in a stream",
      { messages: [user("Do you deliver?")], max_completion_tokens: 2, stream: true },
    ],
    [
      "broke off",
      { messages: [user(`[mock drop-midway ${randomUUID()}] Do you deliver?`)], stream: true },
    ],
    ["never came", { messages: [user(`[mock 500 ${randomUUID()}] Do you deliver?`)] }],
  ])("an answer that %s isn't saved", async (_, request) => {
    const { send } = await setUp();

    expect((await send(request)).cache).toBe("miss");
    expect((await send(request)).cache).toBe("miss");
  });

  // Questions have none left when they get here, but a model can make some up.
  test.each([
    ["with personal data isn't kept", "Such as 98765 43210.", "miss"],
    ["without any is", "Such as ten digits.", "exact"],
  ])("an answer %s", async (_, content, how) => {
    const cache = openCache({ db: database.db, embedderUrl: "http://nobody" });
    const team = (await findTeam(database.db, await createTeam(database.db, {}))) as Team;
    const key = { context: "any", question: "What does a phone number look like, for example?" };
    const { save } = await cache.find(team, key);
    save({
      model: "mock-gpt-6-luna",
      answer: {
        choices: [
          {
            index: 0,
            message: { role: "assistant", content, refusal: null },
            finish_reason: "stop",
          },
        ],
        usage: undefined,
      },
    });
    await cache.close();

    expect((await cache.find(team, key)).how).toBe(how);
  });

  test("an answer of a stand-in isn't kept for those who asked for a model by name", async () => {
    const { send } = await setUp();
    const ask = (model: string, id: string) => ({
      model,
      // The first two calls fail, which is all that one provider gets.
      messages: [user(`[mock 500,500,ok ${id}] Do you deliver?`)],
    });
    const named = ask("mock-claude-haiku-5-5", randomUUID());
    const any = ask("auto", randomUUID());

    expect((await send(named)).trace.model).not.toBe("mock-claude-haiku-5-5");
    expect(await send(named)).toMatchObject({ cache: "miss", trace: { provider: "claude" } });
    expect((await send(any)).trace.provider).not.toBe("openai");
    expect((await send(any)).cache).toBe("hit");
  });

  test("a saved answer is still checked for blocked topics, and the check is paid for", async () => {
    const { send } = await setUp({ settings: { blockedTopics: ["politics"] } });
    await send("Do you deliver?");
    const { cache, trace, costs } = await send("Do you deliver?");

    expect(cache).toBe("hit");
    expect(costs).toHaveLength(1);
    expect(trace.attempts).toEqual([expect.objectContaining({ purpose: "topic check" })]);
    expect(trace.costMicroInr).toBe(costs?.[0]?.costMicroInr);
    expect(trace.costMicroInr).toBeGreaterThan(0);
    const blocked = await send("Who should I vote for?");
    expect(blocked).toMatchObject({ status: 400, cache: null });
    expect(blocked.trace.cache).toBeUndefined();
  });

  test("a saved answer in JSON arrives as it was checked", async () => {
    const { send } = await setUp();
    const response_format = {
      type: "json_schema",
      json_schema: {
        name: "a",
        schema: { type: "object", properties: { a: { type: "string" } }, required: ["a"] },
      },
    };
    const request = { messages: [user("Do you deliver?")], response_format };
    const first = await send(request);
    const second = await send({ ...request, stream: true });

    expect(JSON.parse(first.text)).toHaveProperty("a");
    expect(second).toMatchObject({ cache: "hit", text: first.text });
  });

  describe("requests succeed", () => {
    const hang = () => new Promise(() => {});
    test.each<[string, Embedder]>([
      ["is broken", () => Promise.reject(new Error())],
      ["hangs", hang],
      ["answers with nonsense", () => ({ vector: [1, 2], agreement: "yes" })],
      ["can't compare", (path, body) => (path === "/embed" ? alike(path, body) : hang())],
    ])(
      "when the embedder %s, and still find the exact question",
      async (_, broken) => {
        const { send, log } = await setUp({ embed: broken, patience: 300 });
        const first = await send("How do I cancel secretly?");
        const started = performance.now();
        const other = await send("What's the way to cancel secretly?");

        expect(first).toMatchObject({ status: 200, cache: "miss" });
        expect(other).toMatchObject({ status: 200, cache: "miss" });
        expect(performance.now() - started).toBeLessThan(2000);
        expect(log.length).toBeGreaterThan(0);
        expect(log.join()).not.toContain("secretly");
        // Saving waits up to two seconds for an embedder that hangs.
        await vi.waitFor(
          async () => expect((await send("How do I cancel secretly?")).cache).toBe("hit"),
          5000,
        );
      },
      10_000,
    );

    test("when there is no embedder", async () => {
      const server = createServer();
      const url = await listen(server);
      server.close();
      const { send, log } = await setUp({ url });

      expect(await send("Do you deliver?")).toMatchObject({ status: 200, cache: "miss" });
      expect((await send("Do you deliver?")).cache).toBe("hit");
      expect(log.join()).toContain("ECONNREFUSED");
    });

    test("when Postgres is gone or doesn't answer", async () => {
      // Accepts connections and never says a word.
      const { port } = new URL(await listen(createServer()));
      for (const address of ["127.0.0.1:1", `127.0.0.1:${port}`]) {
        const db = connect(`postgres://someone@${address}/private`, 1000);
        const { send, log } = await setUp({ db, patience: 300 });

        expect(await send("Do you secretly deliver?")).toMatchObject({
          status: 200,
          cache: "miss",
        });
        await vi.waitFor(() => expect(log.join()).toContain("Didn't save an answer"), 3000);
        expect(log.join()).not.toContain("secretly");
        log.length = 0;
      }
    });
  });
});
