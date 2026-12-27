import type { Trace, TraceQueue } from "@tomato/shared/trace-queue";
import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { ApiError, ProviderError, toApiError } from "./errors.ts";

/** What we know about a request so far. Each part of the path adds what it learns. */
export type Notes = Partial<Trace>;

declare module "fastify" {
  interface FastifyRequest {
    trace: Notes;
  }
}

/** Hands a trace to the queue once the request is over, however it ends. */
export function startTrace(request: FastifyRequest, reply: FastifyReply, queue: TraceQueue) {
  const startedAt = new Date();
  request.trace = {};
  // Comes last in every case: after a reply, after an error, and when the caller hangs up.
  reply.raw.once("close", () => {
    // A reply that never reached its end means that the caller left, unless we noted another reason.
    const status = reply.raw.writableFinished ? reply.statusCode : 499;
    const durationMs = Math.ceil(reply.elapsedTime);
    queue.add({ id: request.id, startedAt, status, durationMs, ...request.trace });
  });
}

/**
 * Lets a caller see all requests of a conversation together. Only a UUID, because any other name could
 * hold personal data.
 */
export function readSession(header?: string | string[]) {
  if (header === undefined) return;
  const { success, data } = z.uuid().safeParse(header);
  if (success) return data;
  throw new ApiError(400, "Send a UUID as `X-Tomato-Session`, the same one for a conversation", {
    code: "invalid_session",
  });
}

/** Why something failed. Most messages can quote the caller, so of those only the code. */
export function reasonFor(error: unknown) {
  return (error instanceof ProviderError ? error.message : toApiError(error).code) ?? undefined;
}

/** Callers can send any text as a name, even a long one, or one that Postgres can't store. */
export function traceModelName(notes: Notes, name: string) {
  notes.requestedModel = name.slice(0, 100).replace(/[^ -~]/g, "?");
}

export function traceUsage(
  notes: Notes,
  usage: { prompt_tokens: number; completion_tokens: number },
) {
  notes.promptTokens = usage.prompt_tokens;
  notes.completionTokens = usage.completion_tokens;
}
