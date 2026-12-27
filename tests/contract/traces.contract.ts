import { randomUUID } from "node:crypto";
import { expect, test, vi } from "vitest";
import {
  chat,
  codeWord,
  createTeam,
  defaults,
  expectError,
  findTrace,
  http,
  lookUpTrace,
  user,
} from "./client.ts";
import { bothWays } from "./scenarios.ts";

/** Sends a request to its end, and returns its ID and what came back. */
async function send(key: string, params: Record<string, unknown> | string) {
  const response = await chat(key, params);
  const id = response.headers.get("x-request-id") ?? "";
  expect(id).toMatch(/\S/);
  const reply = await response.text();
  // A stream can spread one word over several pieces.
  const text = Array.from(reply.matchAll(/"content":"([^"]*)"/g), ([, piece]) => piece).join("");
  return { id, status: response.status, reply, text };
}

test.each(bothWays)("shows who answered and how it went, $way", async ({ stream }) => {
  const key = await createTeam();
  const word = codeWord();
  const messages = [user(`Repeat this word and nothing else: ${word}`)];
  const { id, status, text } = await send(key, { messages, stream });
  expect(status).toBe(200);
  expect(text.toLowerCase()).toContain(word);
  const trace = await findTrace(key, id);

  expect(trace).toMatchObject({
    id,
    requested_model: defaults.model,
    provider: expect.stringMatching(/\S/),
    model: expect.stringMatching(/\S/),
    stream,
    status: 200,
    error: null,
  });
  expect(Math.abs(Date.now() - Date.parse(trace.started_at))).toBeLessThan(60_000);
  // Counted even if the caller didn't ask for them.
  expect(trace.prompt_tokens).toBeGreaterThan(0);
  expect(trace.completion_tokens).toBeGreaterThan(0);
  expect(trace.duration_ms).toBeGreaterThan(0);
  if (stream) {
    expect(trace.first_token_ms).toBeGreaterThan(0);
    expect(trace.first_token_ms).toBeLessThanOrEqual(trace.duration_ms);
  } else {
    expect(trace.first_token_ms).toBeNull();
  }
  expect(JSON.stringify(trace).toLowerCase()).not.toContain(word);
});

test("the ID inside the reply finds it too", async () => {
  const key = await createTeam();
  const { id, reply } = await send(key, "Say hello");

  expect((await findTrace(key, JSON.parse(reply).id)).id).toBe(id);
});

test("the requests of one conversation can be seen together", async () => {
  const key = await createTeam();
  const session = randomUUID();
  const headers = { "x-tomato-session": session };
  const ids: string[] = [];
  for (const stream of [false, true]) {
    const response = await chat(key, { messages: [user("Say hello")], stream }, headers);
    await response.text();
    ids.push(response.headers.get("x-request-id") ?? "");
  }
  await send(key, "Say hello, but not in this conversation");

  const list = async (key: string) => {
    const authorization = `Bearer ${key}`;
    const path = `/api/traces?session=${session}`;
    return (await http(path, { headers: { authorization } })).json();
  };
  await vi.waitFor(
    async () => {
      const { traces } = await list(key);
      expect(traces.map((trace: { id: string }) => trace.id)).toEqual(ids);
      expect(traces).toMatchObject([
        { session, stream: false },
        { session, stream: true },
      ]);
    },
    { timeout: 5000, interval: 100 },
  );
  expect(await list(await createTeam())).toEqual({ traces: [] });
});

test("a session that isn't a UUID is refused, so nobody looks for it in vain", async () => {
  const response = await chat(await createTeam(), "Say hello", { "x-tomato-session": "chat-1" });
  expect((await expectError(response, 400)).message).toContain("X-Tomato-Session");
});

test("a refused request is recorded as well", async () => {
  const key = await createTeam();
  const { id, status } = await send(key, { messages: [] });
  expect(status).toBe(400);

  expect(await findTrace(key, id)).toMatchObject({
    status: 400,
    provider: null,
    model: null,
    attempts: [],
  });
});

test("only the team that sent a request can see it", async () => {
  const key = await createTeam();
  const { id } = await send(key, "Say hello");
  await findTrace(key, id);

  expect((await lookUpTrace(await createTeam(), id)).status).toBe(404);
  expect((await lookUpTrace("not-a-key", id)).status).toBe(401);
  expect((await http(`/api/traces/${id}`)).status).toBe(401);
});

test.each(["00000000-0000-4000-8000-000000000000", "nonsense", "%00"])(
  "an ID that nobody has gets a 404: %s",
  async (id) => {
    expect((await lookUpTrace(await createTeam(), id)).status).toBe(404);
  },
);
