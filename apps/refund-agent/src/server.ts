import { readFile } from "node:fs/promises";
import { Readable } from "node:stream";
import fastify, { type FastifyError } from "fastify";
import { APIError } from "openai";
import { z } from "zod";
import { answer } from "./agent.ts";
import { openShop } from "./shop.ts";
import { connect, type Settings } from "./tomato.ts";

const message = z.object({
  text: z.string().trim().min(1, "Write something first").max(1000, "Keep it under 1,000 letters"),
  /** Tomato treats this provider as failing, to show that the chat goes on. */
  broken_provider: z
    .string()
    .regex(/^[\w-]{1,30}$/)
    .nullish(),
});

/** So that no chat gets long and expensive. */
const maxMessages = 20;

const files = {
  "/agent/": ["page.html", "text/html; charset=utf-8"],
  "/agent/geist.woff2": ["geist.woff2", "font/woff2"],
  "/agent/icon.svg": ["icon.svg", "image/svg+xml"],
  "/agent/page.css": ["page.css", "text/css; charset=utf-8"],
  "/agent/page.js": ["page.js", "text/javascript; charset=utf-8"],
  "/agent/theme.js": ["theme.js", "text/javascript; charset=utf-8"],
} as const;

type Options = Settings & { logger?: boolean };

/** The chat page and what it calls. All its addresses are relative, so it works under any path. */
export function createAgent({ logger = false, ...settings }: Options) {
  const app = fastify({ logger, bodyLimit: 10_000 });
  const shop = openShop();
  const tomato = connect(settings);
  /** Chats that are being answered. */
  const busy = new Set<string>();

  app.setErrorHandler((error: FastifyError, request, reply) => {
    if (error.statusCode && error.statusCode < 500) return reply.send(error);
    request.log.error(describe(error));
    return reply.status(500).send(new Error("Something went wrong on our side"));
  });

  app.get("/health", () => ({ status: "ok" }));

  app.get("/agent", (_request, reply) => reply.redirect("agent/"));
  for (const [path, [file, type]] of Object.entries(files)) {
    app.get(path, async (_request, reply) => {
      reply.type(type).header("content-security-policy", "default-src 'self'");
      return readFile(`${import.meta.dirname}/../page/${file}`);
    });
  }

  app.post("/agent/api/chats", async (request) => {
    const id = shop.openChat();
    // The chat works without it, too.
    const providers = await tomato.listProviders().catch((error) => {
      request.log.error(describe(error));
      return [];
    });
    return { id, providers, orders: shop.listOrders(id) };
  });

  type Chat = { Params: { id: string } };

  app.get<Chat>("/agent/api/chats/:id", ({ params: { id } }) => {
    const { handedOver } = findChat(id);
    return { id, handed_over: handedOver, orders: shop.listOrders(id) };
  });

  app.get<Chat>("/agent/api/chats/:id/calls", async ({ params: { id } }) => {
    findChat(id);
    return { calls: await tomato.listCalls(id) };
  });

  app.post<Chat>("/agent/api/chats/:id/messages", (request, reply) => {
    const { id } = request.params;
    const { messages } = findChat(id);
    const { success, data, error } = message.safeParse(request.body);
    if (!success) throw refusal(400, error.issues[0]?.message ?? "This isn't a message");
    if (messages.filter((one) => Object(one).role === "user").length >= maxMessages) {
      throw refusal(400, "This chat has become too long. Please start a new one");
    }
    // Two answers at once would each forget what the other one did.
    if (busy.has(id)) throw refusal(409, "Please wait for the answer first");

    busy.add(id);
    const left = new AbortController();
    reply.raw.once("close", () => {
      busy.delete(id);
      left.abort();
    });
    const turn = {
      ...{ chatId: id, text: data.text, signal: left.signal },
      brokenProvider: data.broken_provider ?? undefined,
    };
    const event = (data: object) => `data: ${JSON.stringify(data)}\n\n`;
    async function* events() {
      try {
        for await (const happening of answer(shop, tomato, turn)) yield event(happening);
        yield event({ type: "end" });
      } catch (error) {
        if (left.signal.aborted) return;
        request.log.error(describe(error));
        yield event({ type: "error", message: explain(error) });
      }
    }
    return reply
      .type("text/event-stream")
      .header("cache-control", "no-cache")
      .send(Readable.from(events()));
  });

  function findChat(id: string) {
    const chat = shop.findChat(id);
    if (!chat) throw refusal(404, "This chat is over. Please start a new one");
    return chat;
  }

  return app;
}

const refusal = (statusCode: number, message: string) =>
  Object.assign(new Error(message), { statusCode });

/** For our log, without the error's own words. They could quote what the customer wrote. */
function describe(error: unknown) {
  if (error instanceof APIError) return `Tomato answered with ${error.status} ${error.code}`;
  return error instanceof Error ? `Failed with a ${error.name}` : "Failed";
}

/** For the customer. */
function explain(error: unknown) {
  const code = error instanceof APIError ? error.code : undefined;
  if (code === "insufficient_quota") {
    return "I've used up my budget for this month. Please come back on the 1st.";
  }
  if (code === "rate_limit_exceeded") {
    return "Too many people are writing to me right now. Please try again in a minute.";
  }
  return "Something went wrong. Please send your message again.";
}
