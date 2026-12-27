import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { cleanLog } from "@tomato/guardrails/clean-log";
import fastify from "fastify";
import { type ChatOptions, chat } from "./chat.ts";
import { ApiError, toApiError } from "./errors.ts";
import { reasonFor } from "./trace.ts";

type Options = ChatOptions & {
  logger?: boolean;
  /** How long it still takes requests once it is told to stop, so that the proxy can notice. */
  noticeMs?: number;
};

export function createGateway({ logger = false, noticeMs = 0, ...options }: Options) {
  const app = fastify({
    logger: logger && cleanLog,
    genReqId: () => randomUUID(),
    // During a restart, still answer requests on connections that are already open.
    return503OnClosing: false,
  });

  // The official libraries show this ID, so a caller can quote it to us.
  app.addHook("onRequest", async (request, reply) => {
    reply.header("x-request-id", request.id);
  });

  let leaving = false;
  let closing = false;
  app.addHook("preClose", async () => {
    leaving = true;
    await sleep(noticeMs);
    closing = true;
  });
  // Fastify keeps a connection for 72 seconds after its last answer, and a restart would wait for it.
  app.addHook("onResponse", async () => {
    if (closing) setImmediate(() => app.server.closeIdleConnections());
  });

  app.setErrorHandler((error, request, reply) => {
    const shown = toApiError(error);
    // For a body that is too long, Fastify hangs up. The caller, still sending, would never see why.
    reply.removeHeader("connection");
    if (shown.status >= 500) request.log.error(error);
    // Every 429 is our own. The official libraries would wait and try again, and nobody would ever
    // hear of the limit.
    if (shown.status === 429) reply.header("x-should-retry", "false");
    if (shown.retryAfter) reply.header("retry-after", shown.retryAfter);
    // Only chat requests have one.
    if (request.trace) request.trace.error = reasonFor(error);
    return reply.status(shown.status).send(shown.body);
  });

  app.setNotFoundHandler((request) => {
    throw new ApiError(404, `Unknown address: ${request.method} ${request.url}`);
  });

  // Only says that this process runs. Restarting it wouldn't repair Postgres or a provider. The proxy
  // asks each second, so it isn't logged.
  app.get("/health", { logLevel: "error" }, (_request, reply) => {
    if (leaving) reply.status(503);
    return { status: leaving ? "leaving" : "ok" };
  });

  app.register(chat, options);
  return app;
}
