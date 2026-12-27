import type { ChatCompletionTool } from "openai/resources/chat/completions";
import { z } from "zod";
import { reasons } from "./rules.ts";
import { minutesLate, type Order, type Shop } from "./shop.ts";

type Tool<Input extends z.ZodObject = z.ZodObject> = {
  description: string;
  input: Input;
  run: (shop: Shop, chatId: string, input: z.output<Input>) => object;
};

/** Keeps the type of `input` for `run`. */
const tool = <Input extends z.ZodObject>(tool: Tool<Input>) => tool as unknown as Tool;

const orderId = z.string().describe("Such as TOM-1234");

const tools: Record<string, Tool> = {
  list_orders: tool({
    description: "Lists the customer's own orders, newest first",
    input: z.object({}),
    run: (shop, chatId) => ({ orders: shop.listOrders(chatId).map(describe) }),
  }),
  get_order: tool({
    description: "Shows one of the customer's orders, with its items and what was refunded",
    input: z.object({ order_id: orderId }),
    run: (shop, chatId, { order_id }) => {
      const order = shop.findOrder(chatId, order_id);
      return order ? describe(order) : { error: "This customer has no order with this ID" };
    },
  }),
  issue_refund: tool({
    description:
      "Pays back the full price of items in one order, if the rules allow it. Otherwise it says why not",
    input: z.object({
      order_id: orderId,
      items: z.array(z.string()).describe("Names, as in the order. For a late one, the fee"),
      reason: z.enum(reasons).describe("What the customer said was wrong"),
    }),
    run: (shop, chatId, { order_id, ...request }) =>
      shop.refund(chatId, { orderId: order_id, ...request }),
  }),
  escalate_to_human: tool({
    description: "Leaves the chat to a human colleague, who writes to the customer within a day",
    input: z.object({ reason: z.string().max(500).describe("What the colleague should know") }),
    run: (shop, chatId, { reason }) => {
      shop.handOver(chatId, reason);
      return { handed_over: true };
    },
  }),
};

/** As the model gets them. */
export const toolList: ChatCompletionTool[] = Object.entries(tools).map(
  ([name, { description, input }]) => {
    const { $schema, ...parameters } = z.toJSONSchema(input);
    return { type: "function", function: { name, description, parameters } };
  },
);

/** Does what the model asks. If it asks for nonsense, it hears what was wrong and can correct it. */
export function runTool(shop: Shop, chatId: string, name: string, input: string): object {
  const tool = Object.hasOwn(tools, name) ? tools[name] : undefined;
  if (!tool) return { error: `There is no tool "${name}"` };
  const { success, data, error } = tool.input.safeParse(parseJson(input));
  return success ? tool.run(shop, chatId, data) : { error: z.prettifyError(error) };
}

function parseJson(text: string): unknown {
  try {
    // Some models send nothing at all when a tool needs no input.
    return JSON.parse(text || "{}");
  } catch {
    return undefined;
  }
}

/** Does the sums with time for the model, because models are bad at them. */
function describe(order: Order) {
  const hours = order.deliveredAt === null ? null : (Date.now() - order.deliveredAt) / 3_600_000;
  return {
    order_id: order.id,
    status: hours === null ? "on its way" : "delivered",
    ...(hours !== null && {
      hours_since_delivery: Math.round(hours),
      minutes_late: minutesLate(order),
    }),
    items: order.items.map(({ name, price, refunded }) => ({ name, price_inr: price, refunded })),
  };
}
