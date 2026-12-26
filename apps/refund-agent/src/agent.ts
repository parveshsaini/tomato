import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";
import type { Shop } from "./shop.ts";
import type { Tomato } from "./tomato.ts";
import { runTool, toolList } from "./tools.ts";

/** How often the model may answer one message, tool calls included. */
export const maxSteps = 8;

const gaveUp =
  "This takes me too long, so I've asked a colleague to look at it. They will write to you within a day.";

export type Happening =
  /** A piece of the answer. */
  | { type: "text"; text: string }
  /** A tool that was used, with what went in and what came out. */
  | { type: "tool"; name: string; input: string; result: object };

type Turn = {
  chatId: string;
  /** What the customer wrote. */
  text: string;
  brokenProvider?: string;
  signal?: AbortSignal;
};

/**
 * Answers a message. The model asks for tools, we run them and send it the results, until it has no
 * more wishes and just answers.
 */
export async function* answer(
  shop: Shop,
  tomato: Tomato,
  { chatId, text, ...options }: Turn,
): AsyncGenerator<Happening> {
  const messages = [
    ...((shop.findChat(chatId)?.messages ?? []) as ChatCompletionMessageParam[]),
    { role: "user" as const, content: text },
  ];

  for (let step = 0; step < maxSteps; step++) {
    const stream = await tomato.ask(chatId, { messages, tools: toolList }, options);
    for await (const { choices } of stream) {
      const text = choices[0]?.delta.content;
      if (text) yield { type: "text", text };
    }
    const { content, tool_calls = [] } = await stream.finalMessage();
    const done = tool_calls.flatMap((call) => {
      if (call.type !== "function") return [];
      const { name, arguments: input } = call.function;
      return { id: call.id, name, input, result: runTool(shop, chatId, name, input) };
    });
    messages.push(
      { role: "assistant", content, ...(done.length > 0 && { tool_calls }) },
      ...done.map(({ id, result }) => ({
        ...{ role: "tool" as const, tool_call_id: id },
        content: JSON.stringify(result),
      })),
    );
    // Before anyone hears of it. If the customer leaves now, the chat still knows what was paid.
    shop.saveMessages(chatId, messages);
    for (const { id, ...happening } of done) yield { type: "tool", ...happening };
    if (done.length === 0) return;
  }

  shop.handOver(chatId, `No answer after ${maxSteps} steps`);
  shop.saveMessages(chatId, [...messages, { role: "assistant", content: gaveUp }]);
  yield { type: "text", text: gaveUp };
}
