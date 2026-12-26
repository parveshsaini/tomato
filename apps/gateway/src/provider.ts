import { z } from "zod";
import { type ChatRequest, isInstruction } from "./chat-request.ts";
import { instructionsIn, readClaude, toClaude } from "./claude.ts";
import type { Meter } from "./cost.ts";
import { ApiError, ProviderError } from "./errors.ts";
import { readEvents } from "./events.ts";

export type Provider = {
  name: string;
  /** Up to and including the version, such as `https://api.openai.com/v1`. */
  url: string;
  apiKey: string;
  model: string;
  /** Gemini has an address that speaks OpenAI's. */
  format: "openai" | "claude";
};

// Loose, so that callers see whatever else a provider counts.
const usage = z.looseObject({
  prompt_tokens: z.int(),
  completion_tokens: z.int(),
  total_tokens: z.int(),
  prompt_tokens_details: z
    .looseObject({ cached_tokens: z.int().nullish(), cache_write_tokens: z.int().nullish() })
    .nullish(),
});

const finishReason = z
  .string()
  // Gemini adds the cause, as in `content_filter: RECITATION`.
  .transform((reason) => reason.replace(/:.*/, ""))
  .pipe(z.enum(["stop", "length", "tool_calls", "content_filter"]));

const chunk = z.object({
  choices: z.array(
    z.object({
      index: z.int(),
      delta: z.object({
        role: z.literal("assistant").optional(),
        content: z.string().nullish(),
        refusal: z.string().nullish(),
        tool_calls: z
          .array(
            z.object({
              // Gemini leaves it out, so we number the calls ourselves.
              index: z.int().optional(),
              id: z.string().optional(),
              type: z.literal("function").optional(),
              function: z
                .object({ name: z.string().optional(), arguments: z.string().optional() })
                .optional(),
            }),
          )
          .optional(),
      }),
      finish_reason: finishReason.nullable().default(null),
    }),
  ),
  usage: usage.nullish(),
});

/** A piece of an answer. The token counts come last, in a piece without a choice. */
export type Chunk = {
  choices: z.output<typeof chunk>["choices"];
  usage?: z.output<typeof usage>;
};

/** Some providers open with an empty piece, which is no answer yet. */
export function saysSomething({ choices: [choice] }: Chunk) {
  const { content, refusal, tool_calls } = choice?.delta ?? {};
  return Boolean(content || refusal || tool_calls?.length);
}

type Limits = {
  /** Aborts when the caller leaves. */
  caller: AbortSignal;
  /** Milliseconds to wait for the first text or tool call. */
  toBegin: number;
  /** Milliseconds to wait for each piece after that. */
  toContinue: number;
};

/** Joins the pieces of an answer, for callers who want it all at once. */
export async function join(chunks: AsyncIterable<Chunk> | Iterable<Chunk>) {
  let content = "";
  let refusal = "";
  let finish_reason: Chunk["choices"][number]["finish_reason"] = null;
  let counts: Chunk["usage"];
  const calls: { id: string; type: "function"; function: { name: string; arguments: string } }[] =
    [];
  for await (const { choices, usage } of chunks) {
    counts = usage ?? counts;
    const [choice] = choices;
    if (!choice) continue;
    content += choice.delta.content ?? "";
    refusal += choice.delta.refusal ?? "";
    finish_reason = choice.finish_reason ?? finish_reason;
    for (const { index = 0, id = "", function: part } of choice.delta.tool_calls ?? []) {
      // Only the first piece of a call names it.
      calls[index] ??= {
        id,
        type: "function",
        function: { name: part?.name ?? "", arguments: "" },
      };
      calls[index].function.arguments += part?.arguments ?? "";
    }
  }
  const message = {
    role: "assistant" as const,
    content: content || (refusal || calls.length > 0 ? null : ""),
    refusal: refusal || null,
    ...(calls.length > 0 && { tool_calls: calls }),
  };
  const choice = { index: 0, message, finish_reason };
  const choices: [typeof choice] = [choice];
  return { choices, usage: counts };
}

export type Answer = Awaited<ReturnType<typeof join>>;

/** Turns a whole answer back into pieces, for a caller who wants a stream. */
export async function* split({ choices, usage }: Answer): AsyncGenerator<Chunk> {
  const [{ index, message, finish_reason }] = choices;
  const tool_calls = message.tool_calls?.map((call, index) => ({ index, ...call }));
  yield { choices: [{ index, delta: { ...message, tool_calls }, finish_reason: null }] };
  yield { choices: [{ index, delta: {}, finish_reason }] };
  if (usage) yield { choices: [], usage };
}

/**
 * Gets the answer in pieces, as OpenAI would send them whichever provider answers. It throws if the
 * answer breaks off before its end. The meter shows at any moment what we have to pay for.
 */
export async function* stream(
  provider: Provider,
  request: ChatRequest,
  limits: Limits,
  meter: Meter,
): AsyncGenerator<Chunk> {
  const tooLong = new AbortController();
  // Also runs while a slow caller keeps us from reading on, so one who stalls can't hold us forever.
  const giveUpAfter = (ms: number) => setTimeout(() => tooLong.abort(), ms);
  let timer = giveUpAfter(limits.toBegin);
  let begun = false;
  let started = false;
  let finished = false;
  let toolCalls = 0;
  try {
    const signal = AbortSignal.any([limits.caller, tooLong.signal]);
    const response = await send(provider, request, signal);
    meter.accepted = true;
    if (!response.body) throw new ProviderError("sent no body");
    const read = provider.format === "claude" ? readClaude() : (data: unknown) => data;
    // Read past [DONE] to the very end. Otherwise the connection can't be used again.
    for await (const data of readEvents(response.body)) {
      if (begun) timer.refresh();
      if (data === "[DONE]") continue;
      const event = chunk.parse(read(JSON.parse(data)));
      // Gemini counts up in every piece, and OpenAI sends the counts once.
      meter.counts = event.usage ?? meter.counts;
      const [choice] = event.choices;
      if (!choice) continue;

      const { delta } = choice;
      meter.received += lengthOf(delta);
      // Gemini repeats the role. A client that joins the pieces would get "assistantassistant".
      if (started) delete delta.role;
      for (const call of delta.tool_calls ?? []) call.index ??= toolCalls++;
      // Gemini gives "stop" as the reason here too, and an agent would take that for an answer.
      if (toolCalls > 0 && choice.finish_reason === "stop") choice.finish_reason = "tool_calls";
      if (request.parallel_tool_calls === false) {
        delta.tool_calls = delta.tool_calls?.filter((call) => call.index === 0);
      }
      started = true;
      finished ||= choice.finish_reason !== null;
      const piece: Chunk = { choices: [choice] };
      if (!begun && saysSomething(piece)) {
        begun = true;
        clearTimeout(timer);
        timer = giveUpAfter(limits.toContinue);
      }
      yield piece;
    }
    if (!finished) throw new ProviderError("broke off its answer", { mayPass: true });
    meter.complete = true;
    if (meter.counts) yield { choices: [], usage: meter.counts };
  } catch (error) {
    throw explain(error, provider, limits.caller, tooLong.signal);
  } finally {
    clearTimeout(timer);
  }
}

/** The bytes that the model wrote, without the JSON around them. */
function lengthOf({ content, refusal, tool_calls = [] }: Chunk["choices"][number]["delta"]) {
  const calls = tool_calls.map(
    ({ function: call }) => `${call?.name ?? ""}${call?.arguments ?? ""}`,
  );
  return Buffer.byteLength([content, refusal, ...calls].join(""));
}

async function send(provider: Provider, request: ChatRequest, signal: AbortSignal) {
  const response = await ask(provider, request, signal);
  if (response.ok) return response;
  if (response.status === 400) throw await readRefusal(response);
  await response.body?.cancel();
  throw new ProviderError(`answered with status ${response.status}`, {
    mayPass: response.status >= 500,
  });
}

/** Sends the request in the form that this provider accepts. */
export function ask(provider: Provider, request: ChatRequest, signal: AbortSignal) {
  const { url, apiKey, model, format } = provider;
  const [address, headers, body] =
    format === "claude"
      ? [
          `${url}/messages`,
          { "x-api-key": apiKey, "anthropic-version": "2026-10-21" },
          toClaude(request, model),
        ]
      : [
          `${url}/chat/completions`,
          { authorization: `Bearer ${apiKey}` },
          toOpenAI(provider, request),
        ];
  return fetch(address, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
}

function toOpenAI({ name, model }: Provider, request: ChatRequest) {
  return {
    ...request,
    messages: name === "gemini" ? toGemini(request.messages) : request.messages,
    model,
    // Hidden thinking uses up a short token limit, and GPT-6 Luna refuses tools and a
    // temperature while it thinks.
    reasoning_effort: "none",
    // Even if the caller wants the answer in one piece. A provider that says nothing is then
    // noticed in seconds, and we always want the token counts.
    stream: true,
    stream_options: { include_usage: true },
  };
}

/**
 * Gemini reads only the last system message and silently drops the others, wherever they stand. So
 * we send it one with everything.
 */
function toGemini(messages: ChatRequest["messages"]): ChatRequest["messages"] {
  const content = instructionsIn(messages).join("\n\n");
  const others = signToolCalls(messages.filter((message) => !isInstruction(message)));
  return content ? [{ role: "system", content }, ...others] : others;
}

/**
 * Gemini refuses a tool call in the conversation unless it carries a hidden signature. Ours may come
 * from another provider, and most clients drop the signature. So every call gets the placeholder
 * that Google accepts instead.
 */
function signToolCalls(messages: ChatRequest["messages"]) {
  const signature = { google: { thought_signature: "skip_thought_signature_validator" } };
  return messages.map((message) =>
    message.role === "assistant" && message.tool_calls
      ? {
          ...message,
          tool_calls: message.tool_calls.map((call) => ({ ...call, extra_content: signature })),
        }
      : message,
  );
}

const refusal = z.preprocess(
  // Gemini puts its error in a list.
  (body) => (Array.isArray(body) ? body[0] : body),
  z.object({
    error: z.object({
      message: z.string(),
      // Gemini repeats the status here, as a number.
      code: z.string().nullish().catch(null),
      param: z.string().nullish(),
    }),
  }),
);

/** The provider says the request itself is wrong, which only the caller can fix. */
async function readRefusal(response: Response) {
  const { error } = refusal.parse(await response.json());
  // Gemini answers a 400 instead of a 401 when our own key is wrong, and Claude does when we have
  // spent all we may.
  if (/\b(api|auth) key\b|\bAPI usage limits\b|\bcredit balance\b/i.test(error.message)) {
    return new ProviderError("refused our key, or has no credit left for us");
  }
  return new ApiError(400, error.message, error);
}

/** Turns whatever went wrong into something our log can hold, without quoting any message. */
function explain(error: unknown, provider: Provider, caller: AbortSignal, tooLong: AbortSignal) {
  if (caller.aborted) return new ApiError(499, "The caller left before the answer was complete");
  if (error instanceof ApiError) return error;
  if (tooLong.aborted) return new ProviderError(`${provider.name} took too long`);
  if (error instanceof ProviderError) {
    return new ProviderError(`${provider.name} ${error.message}`, error);
  }
  // Without the cause, because a JSON error quotes the text it couldn't read.
  if (error instanceof SyntaxError || error instanceof z.ZodError) {
    return new ProviderError(`${provider.name} sent a reply we can't read`);
  }
  return new ProviderError(`${provider.name} can't be reached, or hung up`, {
    cause: error,
    mayPass: true,
  });
}
