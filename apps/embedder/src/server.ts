import { cleanLog } from "@tomato/guardrails/clean-log";
import { compareRequest, embedRequest } from "@tomato/shared/embedder";
import fastify, { type FastifyReply } from "fastify";
import type { z } from "zod";
import type { Models } from "./models.ts";

/** Runs the two models that the gateway's cache needs. */
export function createEmbedder({ embed, compare }: Models, { logger = false } = {}) {
  const app = fastify({
    // Not one line for every request. The gateway asks for nearly each of its own.
    logger: logger && { ...cleanLog, level: "error" },
  });
  // One each, so that a slow comparison doesn't hold up the quick embeddings.
  const inLine = { embed: createLine(), compare: createLine() };

  app.get("/health", () => ({ status: "ok" }));

  app.post("/embed", async (request, reply) => {
    const { text } = parse(embedRequest, request.body);
    return { vector: await inLine.embed(reply, () => embed(text)) };
  });

  app.post("/compare", async (request, reply) => {
    const { a, b } = parse(compareRequest, request.body);
    return { agreement: await inLine.compare(reply, () => compare(a, b)) };
  });

  return app;
}

/** Without the details, which could quote the text. */
function parse<T extends z.ZodType>(schema: T, body: unknown): z.output<T> {
  const { success, data } = schema.safeParse(body);
  if (!success) throw Object.assign(new Error("Not what we expect"), { statusCode: 400 });
  return data;
}

/**
 * Does one job after another, so that a burst never takes the whole processor. A caller who has
 * given up by the time it is their turn is left out. Otherwise the line would never get shorter.
 */
function createLine() {
  let last: Promise<unknown> = Promise.resolve();
  return <T>(reply: FastifyReply, job: () => Promise<T>): Promise<T> => {
    const turn = last.then(() => {
      if (reply.raw.destroyed) throw Object.assign(new Error("Too late"), { statusCode: 499 });
      return job();
    });
    last = turn.catch(() => {});
    return turn;
  };
}
