import { name } from "@tomato/shared/name";
import { z } from "zod";

// Many clients write null for every setting they don't use.
const optional = <T extends z.ZodType>(schema: T) =>
  schema.nullish().transform((value) => value ?? undefined);

const optionalList = <T extends z.ZodType>(item: T) =>
  z
    .array(item)
    .nullish()
    .transform((list) => (list?.length ? list : undefined));

const content = z.union(
  [z.string(), z.array(z.object({ type: z.literal("text"), text: z.string() }))],
  {
    error: "Expected text or a list of text parts. Images, audio and files aren't supported",
  },
);

const toolCall = z.object({
  id: z.string(),
  type: z.literal("function"),
  function: z.object({ name: z.string(), arguments: z.string() }),
});

const message = z.discriminatedUnion(
  "role",
  [
    z.object({ role: z.enum(["system", "developer", "user"]), content }),
    z
      .object({
        role: z.literal("assistant"),
        content: content.nullish(),
        tool_calls: optionalList(toolCall),
      })
      .refine((message) => message.content != null || message.tool_calls, {
        error: "An assistant message needs content or tool calls",
      }),
    z.object({ role: z.literal("tool"), tool_call_id: z.string(), content }),
  ],
  { error: "Expected a message from system, developer, user, assistant or tool" },
);

const jsonSchema = z.record(z.string(), z.unknown());

const tool = z.object({
  type: z.literal("function"),
  function: z.object({
    name: z.string(),
    description: optional(z.string()),
    parameters: optional(jsonSchema),
    strict: optional(z.boolean()),
  }),
});

const toolChoice = z.union(
  [
    z.enum(["none", "auto", "required"]),
    z.object({ type: z.literal("function"), function: z.object({ name: z.string() }) }),
  ],
  { error: "Expected none, auto, required or the name of a function" },
);

const responseFormat = z.discriminatedUnion(
  "type",
  [
    z.object({ type: z.enum(["text", "json_object"]) }),
    z.object({
      type: z.literal("json_schema"),
      json_schema: z.object({
        name: z.string(),
        description: optional(z.string()),
        schema: optional(jsonSchema),
        strict: optional(z.boolean()),
      }),
    }),
  ],
  { error: "Expected the type text, json_object or json_schema" },
);

/** Not in OpenAI's format. Names a prompt of the team, instead of sending it. */
const prompt = z.object(
  {
    name,
    /** Missing for the live one. */
    version: optional(z.int32().positive()),
    variables: optional(
      z.record(
        z.string(),
        z
          .union([z.string(), z.number(), z.boolean()], {
            error: "Expected text, a number, true or false",
          })
          .transform(String),
      ),
    ),
  },
  { error: "Expected an object with the name of a prompt" },
);

const tokenLimit = optional(z.int().positive());

/**
 * What callers may ask for. Fields that aren't here are dropped, not refused: providers differ in
 * what they accept, and callers shouldn't have to know which one they get. So `seed` and the two
 * penalties are missing on purpose. GPT-6 Luna answers a penalty with a 500, and Gemini refuses all
 * three.
 */
export const chatRequest = z
  .object({
    model: z.string().min(1),
    messages: z.array(message).min(1),
    prompt: optional(prompt),
    /** Never leaves the gateway. It only decides on the side in an A/B test, so any mistake is fine. */
    user: z.string().optional().catch(undefined),
    stream: optional(z.boolean()),
    stream_options: optional(z.object({ include_usage: optional(z.boolean()) })),
    max_tokens: tokenLimit,
    max_completion_tokens: tokenLimit,
    temperature: optional(z.number().min(0).max(2)),
    top_p: optional(z.number().min(0).max(1)),
    stop: optional(
      z.union([z.string(), z.array(z.string())], { error: "Expected text or a list of texts" }),
    ),
    n: optional(z.literal(1, { error: "Only one answer per request is supported" })),
    tools: optionalList(tool),
    tool_choice: optional(toolChoice),
    parallel_tool_calls: optional(z.boolean()),
    response_format: optional(responseFormat),
  })
  // Two names for one limit. The newest models refuse the old one.
  .transform(({ messages, max_tokens, max_completion_tokens = max_tokens, ...request }) => ({
    ...request,
    messages: withQuestion(messages),
    max_completion_tokens,
  }));

/** Gemini and Claude refuse instructions without a question, so the last one becomes the question. */
function withQuestion(messages: z.output<typeof message>[]) {
  const last = messages.at(-1);
  if (!last || !messages.every(isInstruction)) return messages;
  return [...messages.slice(0, -1), { role: "user" as const, content: last.content ?? "" }];
}

export function isInstruction({ role }: z.output<typeof message>) {
  return role === "system" || role === "developer";
}

export type ParsedRequest = z.output<typeof chatRequest>;

/** Once the prompt it named is among its messages, and without the name of the user. */
export type ChatRequest = Omit<ParsedRequest, "prompt" | "user">;
