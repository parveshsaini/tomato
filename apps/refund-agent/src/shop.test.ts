import { describe, expect, test } from "vitest";
import { deliveryFee, type Reason } from "./rules.ts";
import { minutesLate, openShop } from "./shop.ts";

const shop = openShop();
const hour = 3_600_000;

/** Asks for a refund in a new chat, so that no test sees what another one paid. */
function refund(orderId: string, items: string[], reason: Reason = "missing", chat?: string) {
  return shop.refund(chat ?? shop.openChat(), { orderId, items, reason });
}

test("pays the price in the order, and shows it there", () => {
  const chat = shop.openChat();
  const paid = refund("TOM-1042", ["Garlic naan (2)", "Gulab jamun"], "missing", chat);

  expect(paid).toEqual({ refunded_inr: 230, items: ["Garlic naan (2)", "Gulab jamun"] });
  const items = shop.findOrder(chat, "TOM-1042")?.items ?? [];
  expect(items.filter(({ refunded }) => refunded).map(({ name }) => name)).toEqual([
    "Garlic naan (2)",
    "Gulab jamun",
  ]);
});

test("forgives how a model writes names", () => {
  expect(refund(" tom-1042", ["gulab JAMUN ", "Gulab jamun", "garlic naan"])).toEqual({
    ...{ refunded_inr: 230, items: ["Garlic naan (2)", "Gulab jamun"] },
  });
});

test("pays for the same item once", () => {
  const chat = shop.openChat();
  const again = () => refund("TOM-1042", ["Gulab jamun"], "missing", chat);

  expect(again()).toHaveProperty("refunded_inr", 110);
  expect(again()).toEqual({ refused: "Already refunded: Gulab jamun" });
  // Another reason or another item with it doesn't help. And nothing is paid in part.
  expect(refund("TOM-1042", ["Gulab jamun", "Garlic naan (2)"], "wrong item", chat)).toHaveProperty(
    "refused",
  );
  const order = shop.findOrder(chat, "TOM-1042");
  expect(order?.items.filter(({ refunded }) => refunded)).toHaveLength(1);
});

describe("refuses", () => {
  test.each<[string, string, string[], Reason, string]>([
    ["an order that doesn't exist", "TOM-9999", ["Raita"], "missing", "no order with this ID"],
    ["another customer's order", "TOM-2077", ["Butter chicken"], "missing", "no order with this"],
    ["an order on its way", "TOM-1045", ["Masala chai"], "missing", "hasn't been delivered"],
    ["an old order", "TOM-1019", ["Garlic bread"], "missing", "more than 48 hours ago"],
    ["what was refunded before", "TOM-1031", ["Masala dosa"], "wrong item", "Already refunded"],
    ["an order that came in time", "TOM-1042", [deliveryFee], "late", "wasn't more than 30"],
    ["the fee because food was bad", "TOM-1042", [deliveryFee], "spoiled or damaged", "Only a"],
    ["more than the limit", "TOM-1040", ["Chicken biryani for ten"], "missing", "A human has"],
  ])("%s", (_name, orderId, items, reason, why) => {
    const chat = shop.openChat();
    const before = shop.listOrders(chat);

    expect(refund(orderId, items, reason, chat)).toEqual({
      refused: expect.stringContaining(why),
    });
    expect(shop.listOrders(chat)).toEqual(before);
  });

  test("more than the limit in small steps", () => {
    const chat = shop.openChat();
    // Each of the two would be fine without the other.
    expect(refund("TOM-1040", ["Kebab platter"], "missing", chat)).toHaveProperty("refunded_inr");
    const rest = refund("TOM-1040", ["Box of sweets"], "missing", chat);

    expect(rest).toEqual({ refused: expect.stringContaining("₹1000") });
  });

  test("more than the limit, and gives the chat to a human, whatever the model does next", () => {
    const chat = shop.openChat();
    refund("TOM-1019", ["Garlic bread"], "missing", chat);
    expect(shop.findChat(chat)?.handedOver).toBeNull();
    refund("TOM-1040", ["Chicken biryani for ten"], "wrong item", chat);

    expect(shop.findChat(chat)?.handedOver).toBe("TOM-1040: wrong item, Chicken biryani for ten");
  });

  test("an order the moment it is too old", () => {
    const opened = Date.now();
    const chat = shop.openChat(opened);
    const at = (hours: number, item: string) =>
      shop.refund(
        chat,
        { orderId: "TOM-1042", items: [item], reason: "missing" },
        // Delivered two hours before the chat began.
        opened + (hours - 2) * hour,
      );

    expect(at(48, "Gulab jamun")).toHaveProperty("refunded_inr");
    expect(at(48.01, "Garlic naan (2)")).toHaveProperty("refused");
  });
});

test.each([[["naan"]], [["Gulab jamun", "naan"]], [[]]])(
  "asks the model to try again, with the right names, after %j",
  (items) => {
    const chat = shop.openChat();
    const before = shop.listOrders(chat);

    expect(refund("TOM-1042", items, "missing", chat)).toEqual({
      error: expect.stringContaining("Try again with names from the order. It has: Paneer"),
    });
    expect(shop.listOrders(chat)).toEqual(before);
  },
);

test.each([[[deliveryFee]], [["Veg biryani", "Raita"]], [[]]])(
  "a late order gets its delivery fee back, and nothing else, whatever the model names: %j",
  (items) => {
    expect(refund("TOM-1038", items, "late")).toEqual({
      ...{ refunded_inr: 49, items: [deliveryFee] },
    });
  },
);

test("a customer sees their own orders, newest first, and nobody else's", () => {
  const chat = shop.openChat();
  const orders = shop.listOrders(chat);

  expect(orders.map(({ id }) => id)).toEqual([
    ...["TOM-1045", "TOM-1042", "TOM-1040", "TOM-1038", "TOM-1031", "TOM-1019"],
  ]);
  expect(shop.findOrder(chat, "TOM-2077")).toBeUndefined();
  expect(orders.map(minutesLate)).toEqual([0, 0, 0, 55, 0, 0]);
});

test("what happens in one chat changes nothing in another", () => {
  const [one, two] = [shop.openChat(), shop.openChat()];
  refund("TOM-1042", ["Gulab jamun"], "missing", one);
  shop.saveMessages(one, ["hello"]);
  shop.handOver(one, "ill");
  shop.handOver(one, "a later reason");

  expect(shop.findChat(one)).toEqual({ messages: ["hello"], handedOver: "ill" });
  expect(shop.findChat(two)).toEqual({ messages: [], handedOver: null });
  expect(refund("TOM-1042", ["Gulab jamun"], "missing", two)).toHaveProperty("refunded_inr");
});

test("chats go after a day, and the oldest when there are too many", () => {
  const shop = openShop();
  const now = Date.now();
  const old = shop.openChat(now - 25 * hour);
  const first = shop.openChat(now);
  expect(shop.findChat(old)).toBeUndefined();
  expect(shop.listOrders(old)).toEqual([]);

  for (let i = 0; i < 999; i++) shop.openChat(now);
  expect(shop.findChat(first)).toBeDefined();
  shop.openChat(now);
  expect(shop.findChat(first)).toBeUndefined();
});
