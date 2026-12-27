import OpenAI from "openai";
import { expect, vi } from "vitest";

const url = process.env.CONTRACT_URL ?? "";

/** Set when the target has no test hooks, such as OpenAI's own API. */
export const ownKey = process.env.CONTRACT_KEY;

/** Sent with every chat request. A test can override them. */
export const defaults = {
  model: "auto",
  max_completion_tokens: 200,
  ...JSON.parse(process.env.CONTRACT_PARAMS ?? "{}"),
};

export type Params = Record<string, unknown>;
type Headers = Record<string, string>;

export type Answer = {
  text: string;
  toolCalls: OpenAI.ChatCompletionMessageFunctionToolCall[];
  finishReason: string | null;
  model: string;
  usage: OpenAI.CompletionUsage | null | undefined;
  /** Only for streams. */
  chunks: OpenAI.ChatCompletionChunk[];
  /** Milliseconds between the first and last piece of text. Only for streams. */
  streamedFor: number;
};

/** The official OpenAI library. Its silent retries are off, so a hidden failure can't pass. */
export function sdk(apiKey: string, options: { maxRetries?: number } = {}) {
  return new OpenAI({ apiKey, baseURL: `${url}/v1`, maxRetries: 0, ...options });
}

export function http(path: string, options: RequestInit = {}) {
  return fetch(url + path, options);
}

export function post(path: string, body?: unknown, headers: Headers = {}) {
  return http(path, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

/** Creates a team, so that no test shares limits, spend or saved answers with another. */
export async function createTeam(settings: Params = {}): Promise<string> {
  if (ownKey) return ownKey;
  const response = await post("/api/eval/team", settings);
  await expectOk(response);
  const { api_key } = await response.json();
  expect(api_key).toMatch(/^\S{8,}$/);
  return api_key;
}

export async function listProviders(): Promise<string[]> {
  const response = await http("/api/eval/providers");
  await expectOk(response);
  return (await response.json()).providers;
}

/** Sends a chat request and returns whatever comes back. A string is a single user message. */
export function chat(key: string, params: Params | string, headers: Headers = {}) {
  const body = typeof params === "string" ? { messages: [user(params)] } : params;
  return post(
    "/v1/chat/completions",
    { ...defaults, ...body },
    { authorization: `Bearer ${key}`, ...headers },
  );
}

/** Sends a chat request that must succeed, and checks every part of the reply's shape. */
export async function ask(
  key: string,
  params: Params | string,
  headers: Headers = {},
): Promise<Answer> {
  const response = await chat(key, params, headers);
  await expectOk(response);
  const streamed = typeof params === "object" && params.stream === true;
  return streamed ? readStream(response) : readWhole(response);
}

export function lookUpTrace(key: string, id: string) {
  return http(`/api/traces/${id}`, { headers: { authorization: `Bearer ${key}` } });
}

/** Waits a little, because a request is recorded after its reply. */
export async function findTrace(key: string, id: string) {
  return vi.waitFor(
    async () => {
      const response = await lookUpTrace(key, id);
      expect(response.status, "a request can be looked up within a few seconds").toBe(200);
      return response.json();
    },
    { timeout: 5000, interval: 100 },
  );
}

export const user = (content: unknown) => ({ role: "user", content });
export const system = (content: string) => ({ role: "system", content });
export const chaos = (provider: string) => ({ "x-tomato-chaos": `fail-provider=${provider}` });

/**
 * A made-up word that a model can repeat, and that can't be in a reply by accident. With more letters
 * it could turn out rude, and Claude refuses to repeat such a word. A longer one gets misspelt.
 */
export function codeWord() {
  const pick = (letters: string) => letters[Math.floor(Math.random() * letters.length)];
  return Array.from({ length: 4 }, () => `${pick("dmnrv")}${pick("aei")}`).join("");
}

export async function expectOk(response: Response) {
  if (response.ok) return;
  throw new Error(`Expected success, got ${response.status}: ${await start(response)}`);
}

/** Checks for an error in OpenAI's shape, and returns it. */
export async function expectError(response: Response, status: number) {
  if (response.status !== status) {
    throw new Error(`Expected ${status}, got ${response.status}: ${await start(response)}`);
  }
  expect(response.headers.get("content-type")).toContain("application/json");
  const { error } = await response.json();
  expect(error).toMatchObject({ message: expect.stringMatching(/\S/), type: expect.any(String) });
  // Present even when null, because some clients read them without checking.
  expect(error).toHaveProperty("param");
  expect(error).toHaveProperty("code");
  return error as { message: string; type: string; param: string | null; code: string | null };
}

async function start(response: Response) {
  return (await response.text()).slice(0, 300);
}

async function readWhole(response: Response): Promise<Answer> {
  const body: OpenAI.ChatCompletion = await response.json();
  expect(body).toMatchObject({
    id: expect.stringMatching(/\S/),
    object: "chat.completion",
    created: expect.any(Number),
    model: expect.stringMatching(/\S/),
    choices: [{ index: 0, message: { role: "assistant" } }],
  });
  expect(body.choices).toHaveLength(1);
  // Seconds. In milliseconds it would be a date thousands of years away.
  expect(Math.abs(Date.now() / 1000 - body.created)).toBeLessThan(24 * 60 * 60);
  expectUsage(body.usage);

  const choice = body.choices[0] as OpenAI.ChatCompletion.Choice;
  const toolCalls = (choice.message.tool_calls ?? []) as Answer["toolCalls"];
  expectToolCalls(toolCalls, choice.finish_reason);
  return {
    text: choice.message.content ?? "",
    toolCalls,
    finishReason: choice.finish_reason,
    model: body.model,
    usage: body.usage,
    chunks: [],
    streamedFor: 0,
  };
}

async function readStream(response: Response): Promise<Answer> {
  expect(response.headers.get("content-type")).toContain("text/event-stream");

  const chunks: OpenAI.ChatCompletionChunk[] = [];
  const textTimes: number[] = [];
  let ended = false;
  for await (const data of readEvents(response)) {
    expect(ended, "nothing may follow [DONE]").toBe(false);
    if (data === "[DONE]") {
      ended = true;
      continue;
    }
    const chunk = JSON.parse(data);
    if (chunk.error) throw new Error(`The stream ended with an error: ${data}`);
    chunks.push(chunk);
    if (chunk.choices[0]?.delta.content) textTimes.push(performance.now());
  }
  expect(ended, "the stream must end with [DONE]").toBe(true);

  const [first] = chunks;
  if (!first) throw new Error("The stream had no chunks");
  expect(first.id).toMatch(/\S/);
  for (const chunk of chunks) {
    expect(chunk).toMatchObject({ id: first.id, object: "chat.completion.chunk" });
    expect(chunk).toMatchObject({ created: first.created, model: first.model });
  }

  const choices = chunks.flatMap((chunk) => chunk.choices);
  const finishReasons = choices.map((choice) => choice.finish_reason).filter(Boolean);
  expect(finishReasons, "exactly one chunk gives the finish reason").toHaveLength(1);
  expect(choices[0]?.delta.role).toBe("assistant");
  // Some clients join the texts of all chunks, so a second role would give "assistantassistant".
  for (const { delta } of choices.slice(1)) expect(delta.role ?? null).toBeNull();

  const toolCalls: Answer["toolCalls"] = [];
  for (const part of choices.flatMap((choice) => choice.delta.tool_calls ?? [])) {
    // Only the first part of a call names it. The rest are matched to it by index.
    const call = toolCalls[part.index];
    if (call) {
      call.function.arguments += part.function?.arguments ?? "";
    } else {
      toolCalls[part.index] = {
        id: part.id ?? "",
        type: "function",
        function: { name: part.function?.name ?? "", arguments: part.function?.arguments ?? "" },
      };
    }
  }
  expectToolCalls(toolCalls, finishReasons[0] ?? null);

  return {
    text: choices.map((choice) => choice.delta.content ?? "").join(""),
    toolCalls,
    finishReason: finishReasons[0] ?? null,
    model: first.model,
    usage: chunks.at(-1)?.usage,
    chunks,
    streamedFor: (textTimes.at(-1) ?? 0) - (textTimes[0] ?? 0),
  };
}

async function* readEvents(response: Response) {
  let buffer = "";
  for await (const text of (response.body as ReadableStream).pipeThrough(new TextDecoderStream())) {
    const events = (buffer + text).split(/\r?\n\r?\n/);
    buffer = events.pop() ?? "";
    for (const event of events) {
      const data = event
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice("data:".length).trimStart());
      // An event without data is a comment that keeps the connection open.
      if (data.length > 0) yield data.join("\n");
    }
  }
  expect(buffer.trim(), "the stream broke off in the middle of an event").toBe("");
}

function expectToolCalls(calls: Answer["toolCalls"], finishReason: string | null) {
  expect(["stop", "length", "tool_calls", "content_filter"]).toContain(finishReason);
  if (calls.length > 0) expect(["tool_calls", "stop"]).toContain(finishReason);

  for (const call of calls) {
    expect(call).toMatchObject({ type: "function", id: expect.stringMatching(/\S/) });
    expect(call.function.name).toMatch(/\S/);
    // A string that contains JSON, never an object.
    expect(call.function.arguments).toBeTypeOf("string");
    JSON.parse(call.function.arguments);
  }
  expect(new Set(calls.map((call) => call.id)).size, "tool call IDs are unique").toBe(calls.length);
}

export function expectUsage(usage: OpenAI.CompletionUsage | null | undefined) {
  if (!usage) throw new Error("The reply has no token counts");
  expect(usage.prompt_tokens).toBeGreaterThan(0);
  expect(usage.completion_tokens).toBeGreaterThan(0);
  expect(usage.total_tokens).toBe(usage.prompt_tokens + usage.completion_tokens);
}
