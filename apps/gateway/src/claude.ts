import { z } from "zod";
import { type ChatRequest, isInstruction } from "./chat-request.ts";
import { ProviderError } from "./errors.ts";
import type { Chunk } from "./provider.ts";

// Claude has a format of its own: https://platform.claude.com/docs/en/api/messages

type Message = ChatRequest["messages"][number];

/** The most it can write. It insists on a limit, also when the caller doesn't care. */
const maxTokens = 128_000;

// It has no setting for JSON without a schema. Unless told, it puts it in a code fence.
const jsonOnly =
  "Give your final answer as a JSON object and nothing else: no code fence, and no words before or after it.";

// Otherwise it answers in JSON at once, and makes up what the tool would have told it.
const toolsFirst =
  "The JSON output format applies to your final answer only. When you need a tool, call it first, with no text before the call, and write the JSON once you have the results.";

/** Says what the caller asked for in Claude's words. It refuses `temperature` and `top_p`. */
export function toClaude(request: ChatRequest, model: string) {
  const { messages, tools, tool_choice: choice, response_format: format, stop } = request;
  const system = instructionsIn(messages);
  if (format?.type === "json_object") system.push(jsonOnly);
  if (tools && format && format.type !== "text") system.push(toolsFirst);

  return {
    model,
    max_tokens: Math.min(request.max_completion_tokens ?? maxTokens, maxTokens),
    // It would use up a short token limit, as with the other models.
    thinking: { type: "disabled" },
    system: system.join("\n\n"),
    messages: messages.filter((message) => !isInstruction(message)).map(toMessage),
    stop_sequences: stop === undefined ? undefined : [stop].flat(),
    tools: tools?.map(({ function: { name, description, strict, parameters } }) => ({
      ...{ name, description, strict },
      input_schema: { type: "object", ...parameters },
    })),
    tool_choice: choice && toChoice(choice),
    output_config:
      format?.type === "json_schema"
        ? { format: { type: "json_schema", schema: format.json_schema.schema } }
        : undefined,
    stream: true,
  };
}

/** For a model that takes its instructions as one text. Blank ones are left out. */
export function instructionsIn(messages: Message[]) {
  return messages
    .filter(isInstruction)
    .map(({ content }) => textOf(content))
    .filter(Boolean);
}

function toMessage(message: Message) {
  const content = blocksOf(message.content);
  if (message.role === "tool") {
    const tool_use_id = toId(message.tool_call_id);
    return { role: "user", content: [{ type: "tool_result", tool_use_id, content }] };
  }
  if (message.role !== "assistant") return { role: "user", content };
  const calls = (message.tool_calls ?? []).map(({ id, function: { name, arguments: args } }) => ({
    ...{ type: "tool_use", id: toId(id), name },
    input: toInput(args),
  }));
  return { role: "assistant", content: [...content, ...calls] };
}

/** Without empty ones, which it refuses. Many clients send an empty text along with a tool call. */
function blocksOf(content: Message["content"]) {
  const parts = typeof content === "string" ? [{ type: "text", text: content }] : (content ?? []);
  return parts.filter(({ text }) => text.trim());
}

const textOf = (content: Message["content"]) =>
  blocksOf(content)
    .map(({ text }) => text)
    .join("\n");

/** Another provider may have named the call, and Claude takes only these characters. */
const toId = (id: string) => id.replace(/[^\w-]/g, "_");

/** An object instead of text. If a model once wrote something else, Claude may see that too. */
function toInput(text: string): object {
  if (!text) return {};
  try {
    const input = JSON.parse(text);
    if (typeof input === "object" && input && !Array.isArray(input)) return input;
  } catch {
    // Not even JSON.
  }
  return { invalid_json: text };
}

function toChoice(choice: NonNullable<ChatRequest["tool_choice"]>) {
  if (typeof choice === "object") return { type: "tool", name: choice.function.name };
  return { type: choice === "required" ? "any" : choice };
}

const tokens = z.object({ input_tokens: z.int().optional(), output_tokens: z.int().optional() });

// Only what we use, and all of it optional, because new kinds of events may come at any time.
const event = z.object({
  type: z.string(),
  message: z.object({ usage: tokens }).optional(),
  usage: tokens.optional(),
  content_block: z
    .object({ type: z.string(), id: z.string().optional(), name: z.string().optional() })
    .optional(),
  delta: z
    .object({
      text: z.string().optional(),
      partial_json: z.string().optional(),
      stop_reason: z.string().nullish(),
    })
    .optional(),
  error: z.object({ type: z.string() }).optional(),
});

const reasons: Record<string, string> = {
  end_turn: "stop",
  stop_sequence: "stop",
  max_tokens: "length",
  model_context_window_exceeded: "length",
  tool_use: "tool_calls",
  refusal: "content_filter",
};

/** Turns each event of one answer into the piece that OpenAI would have sent instead. */
export function readClaude() {
  let calls = 0;
  /** A call that has begun, but has no arguments yet. */
  let bare = false;
  let counts: z.output<typeof tokens> = {};

  type Delta = Chunk["choices"][number]["delta"];
  const piece = (delta: Delta, finish_reason: string | null = null) => ({
    choices: [{ index: 0, delta, finish_reason }],
  });
  const args = (text: string) =>
    piece({ tool_calls: [{ index: calls - 1, function: { arguments: text } }] });

  function translate({ type, content_block: block, delta, error }: z.output<typeof event>) {
    if (error) throw new ProviderError(`broke off with ${error.type}`, { mayPass: true });
    if (type === "message_start") return piece({ role: "assistant", content: "" });
    if (block?.type === "tool_use") {
      bare = true;
      const { id, name } = block;
      return piece({
        tool_calls: [{ index: calls++, id, type: "function", function: { name, arguments: "" } }],
      });
    }
    if (type === "content_block_stop" && bare) {
      bare = false;
      return args("{}");
    }
    if (delta?.partial_json) {
      bare = false;
      return args(delta.partial_json);
    }
    if (delta?.text) return piece({ content: delta.text });
    // An unknown reason stays as it is, and is refused by whoever checks this piece.
    if (delta?.stop_reason) return piece({}, reasons[delta.stop_reason] ?? delta.stop_reason);
    return { choices: [] };
  }

  return (data: unknown) => {
    const { message, usage = message?.usage, ...rest } = event.parse(data);
    const translated = translate(rest);
    if (!usage) return translated;
    // They come at the start and again at the end, and the last ones count.
    counts = { ...counts, ...usage };
    const { input_tokens = 0, output_tokens = 0 } = counts;
    return {
      ...translated,
      usage: {
        prompt_tokens: input_tokens,
        completion_tokens: output_tokens,
        total_tokens: input_tokens + output_tokens,
      },
    };
  };
}
