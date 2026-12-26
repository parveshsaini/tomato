import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import {
  deliveryFee,
  hoursToComplain,
  minutesAllowed,
  mostPerOrder,
  type Reason,
} from "./rules.ts";
import { customer, sampleOrders } from "./sample-orders.ts";

const minute = 60_000;
const hour = 60 * minute;

/** How long a chat is kept, and how many. The oldest go first. */
const maxAge = 24 * hour;
const maxChats = 1000;

export type Order = {
  id: string;
  /** Milliseconds since 1970, as in the whole shop. */
  promisedAt: number;
  /** Null while it is on its way. */
  deliveredAt: number | null;
  items: { name: string; price: number; refunded: boolean }[];
};

export type RefundRequest = { orderId: string; items: string[]; reason: Reason };

/**
 * The mock shop. Every chat gets a copy of its own, so what one visitor does never changes what the
 * next one sees. It lives in memory, because what customers write has no business on a disk.
 */
export function openShop() {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE chats (
      id TEXT PRIMARY KEY,
      opened_at INTEGER NOT NULL,
      messages TEXT NOT NULL DEFAULT '[]',
      handed_over TEXT
    ) STRICT;
    CREATE TABLE orders (
      chat_id TEXT NOT NULL REFERENCES chats ON DELETE CASCADE,
      id TEXT NOT NULL,
      customer TEXT NOT NULL,
      promised_at INTEGER NOT NULL,
      delivered_at INTEGER,
      PRIMARY KEY (chat_id, id)
    ) STRICT;
    CREATE TABLE items (
      chat_id TEXT NOT NULL,
      order_id TEXT NOT NULL,
      name TEXT NOT NULL,
      price_inr INTEGER NOT NULL,
      PRIMARY KEY (chat_id, order_id, name),
      FOREIGN KEY (chat_id, order_id) REFERENCES orders ON DELETE CASCADE
    ) STRICT;
    -- Its key is what makes paying twice impossible, whatever the code above it does.
    CREATE TABLE refunds (
      chat_id TEXT NOT NULL,
      order_id TEXT NOT NULL,
      item TEXT NOT NULL,
      reason TEXT NOT NULL,
      paid_at INTEGER NOT NULL,
      PRIMARY KEY (chat_id, order_id, item),
      FOREIGN KEY (chat_id, order_id, item) REFERENCES items ON DELETE CASCADE
    ) STRICT;`);

  function inOneGo<T>(work: () => T): T {
    db.exec("BEGIN");
    try {
      const result = work();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  function pay(chatId: string, orderId: string, item: string, reason: Reason, now: number) {
    db.prepare("INSERT INTO refunds VALUES (?, ?, ?, ?, ?)").run(
      ...[chatId, orderId, item, reason, now],
    );
  }

  /** Starts a chat for the sample customer, and returns its ID. Whoever has that can continue it. */
  function openChat(now = Date.now()) {
    const chatId = randomUUID();
    inOneGo(() => {
      db.prepare("INSERT INTO chats (id, opened_at) VALUES (?, ?)").run(chatId, now);
      // SQLite numbers the rows in the order they came.
      db.prepare(
        "DELETE FROM chats WHERE opened_at < ? OR rowid <= (SELECT max(rowid) FROM chats) - ?",
      ).run(now - maxAge, maxChats);
      for (const order of sampleOrders) {
        const deliveredAt =
          order.hoursAgo === undefined ? null : Math.round(now - order.hoursAgo * hour);
        const promisedAt = (deliveredAt ?? now + 20 * minute) - (order.minutesLate ?? 0) * minute;
        db.prepare("INSERT INTO orders VALUES (?, ?, ?, ?, ?)").run(
          ...[chatId, order.id, order.customer ?? customer, promisedAt, deliveredAt],
        );
        for (const [name, price] of Object.entries(order.items)) {
          db.prepare("INSERT INTO items VALUES (?, ?, ?, ?)").run(chatId, order.id, name, price);
        }
        for (const item of order.refunded ?? []) {
          pay(chatId, order.id, item, "spoiled or damaged", now);
        }
      }
    });
    return chatId;
  }

  /** Undefined if there is no such chat, or no longer. */
  function findChat(chatId: string) {
    const chat = db.prepare("SELECT messages, handed_over FROM chats WHERE id = ?").get(chatId);
    return (
      chat && {
        messages: JSON.parse(String(chat.messages)) as unknown[],
        handedOver: chat.handed_over as string | null,
      }
    );
  }

  function saveMessages(chatId: string, messages: unknown[]) {
    db.prepare("UPDATE chats SET messages = ? WHERE id = ?").run(JSON.stringify(messages), chatId);
  }

  /** The customer's own orders, newest first. Nobody ever gets to see another customer's. */
  function listOrders(chatId: string): Order[] {
    const orders = db
      .prepare(
        `SELECT id, promised_at, delivered_at FROM orders WHERE chat_id = ? AND customer = ?
         ORDER BY promised_at DESC`,
      )
      .all(chatId, customer);
    const items = db
      .prepare(
        `SELECT items.order_id, name, price_inr, paid_at FROM items LEFT JOIN refunds
           ON refunds.chat_id = items.chat_id AND refunds.order_id = items.order_id AND item = name
         WHERE items.chat_id = ? ORDER BY items.rowid`,
      )
      .all(chatId);
    return orders.map((order) => ({
      id: String(order.id),
      promisedAt: Number(order.promised_at),
      deliveredAt: order.delivered_at === null ? null : Number(order.delivered_at),
      items: items
        .filter((item) => item.order_id === order.id)
        .map((item) => ({
          name: String(item.name),
          price: Number(item.price_inr),
          refunded: item.paid_at !== null,
        })),
    }));
  }

  function findOrder(chatId: string, orderId: string) {
    const wanted = orderId.trim().toUpperCase();
    return listOrders(chatId).find(({ id }) => id === wanted);
  }

  /**
   * Pays for items if the rules allow it, and says why not otherwise. The model only proposes, so
   * nothing here trusts it. It can't even name an amount: that comes from the order.
   */
  function refund(chatId: string, { orderId, items, reason }: RefundRequest, now = Date.now()) {
    const refused = (why: string) => ({ refused: why });
    const order = findOrder(chatId, orderId);
    // The same words for another customer's order, so that nobody learns that it exists.
    if (!order) return refused("This customer has no order with this ID");
    if (order.deliveredAt === null) return refused("The order hasn't been delivered yet");
    if (now - order.deliveredAt > hoursToComplain * hour) {
      return refused(`The order was delivered more than ${hoursToComplain} hours ago`);
    }
    if (reason === "late" && minutesLate(order) <= minutesAllowed) {
      return refused(`The order wasn't more than ${minutesAllowed} minutes late`);
    }

    // A late order has one possible refund. A model that named the food instead got nothing.
    const names = new Set(reason === "late" ? [plain(deliveryFee)] : items.map(plain));
    const chosen = order.items.filter(({ name }) => names.has(plain(name)));
    if (chosen.length === 0 || chosen.length < names.size) {
      const real = order.items.map(({ name }) => name).join(", ");
      // No refusal, because the customer can't do anything about it.
      return { error: `Try again with names from the order. It has: ${real}` };
    }
    if (reason !== "late" && chosen.some(({ name }) => name === deliveryFee)) {
      return refused("Only a late order gets its delivery fee back");
    }
    const paid = chosen.filter(({ refunded }) => refunded).map(({ name }) => name);
    if (paid.length > 0) return refused(`Already refunded: ${paid.join(", ")}`);

    const amount = sumOf(chosen);
    if (sumOf(order.items.filter(({ refunded }) => refunded)) + amount > mostPerOrder) {
      // Not left to the model. One told a customer that it had asked a human, and never did.
      handOver(chatId, `${order.id}: ${reason}, ${chosen.map(({ name }) => name).join(", ")}`);
      return refused(
        `This comes to more than ₹${mostPerOrder} for one order. A human has the chat now, and will write within a day`,
      );
    }
    inOneGo(() => {
      for (const { name } of chosen) pay(chatId, order.id, name, reason, now);
    });
    return { refunded_inr: amount, items: chosen.map(({ name }) => name) };
  }

  /** Leaves the chat to a human, who would find it in a list. The first reason stays. */
  function handOver(chatId: string, reason: string) {
    db.prepare("UPDATE chats SET handed_over = coalesce(handed_over, ?) WHERE id = ?").run(
      ...[reason, chatId],
    );
  }

  return { openChat, findChat, saveMessages, listOrders, findOrder, refund, handOver };
}

export type Shop = ReturnType<typeof openShop>;

/** Models often leave out how many there were, as in "Garlic naan (2)". */
const plain = (name: string) =>
  name
    .toLowerCase()
    .replace(/\(\d+\)/, "")
    .trim();

const sumOf = (items: Order["items"]) => items.reduce((sum, { price }) => sum + price, 0);

/** Zero if it came in time, or is still on its way. */
export function minutesLate({ promisedAt, deliveredAt }: Order) {
  return Math.max(0, Math.round(((deliveredAt ?? promisedAt) - promisedAt) / minute));
}
