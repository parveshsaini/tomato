import { z } from "zod";

/** An answer that counts as right. */
const accepted = z.union([
  z.strictObject({
    /** The model calls this tool, with at least these arguments. */
    tool: z.string().min(1).max(100),
    arguments: z.record(z.string(), z.unknown()).optional(),
  }),
  z.strictObject({
    /** The model calls no tool and says this, in capitals or not. An empty text accepts any words. */
    text: z.string().max(1000),
  }),
]);

const variables = z.record(z.string(), z.string());

/** What a team tests its prompts with. */
export const dataset = z.strictObject({
  /** Goes with every case, in OpenAI's words. The run itself adds the model and the prompt. */
  request: z
    .strictObject({
      tools: z.array(z.unknown()).max(100).optional(),
      tool_choice: z.unknown().optional(),
      parallel_tool_calls: z.boolean().optional(),
      response_format: z.unknown().optional(),
      temperature: z.number().optional(),
      max_completion_tokens: z.int().positive().optional(),
    })
    .default({}),
  /** For the prompt. A case can add its own. */
  variables: variables.default({}),
  cases: z
    .array(
      z.strictObject({
        name: z.string().trim().min(1).max(100),
        messages: z.array(z.record(z.string(), z.unknown())).min(1),
        variables: variables.default({}),
        /** One of these is enough. */
        accept: z.array(accepted).min(1).max(20),
      }),
    )
    .min(1)
    .max(200)
    .refine(
      (cases) => new Set(cases.map(({ name }) => name)).size === cases.length,
      "Two cases have the same name",
    ),
});

export type Dataset = z.output<typeof dataset>;
export type Case = Dataset["cases"][number];
