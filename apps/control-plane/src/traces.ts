import { findTrace, listSession } from "@tomato/db";
import { toRupees } from "@tomato/shared/money";
import type { FastifyPluginCallback } from "fastify";
import { z } from "zod";
import { type Options, refusal, requireTeam } from "./team.ts";

/** Shows a team what happened to its requests. */
export const traces: FastifyPluginCallback<Options> = (app, options, done) => {
  const { db } = options;
  app.get<{ Querystring: { session?: unknown } }>("/api/traces", async (request) => {
    const team = await requireTeam(options, request);
    const { success, data: session } = z.uuid().safeParse(request.query.session);
    if (!success) throw refusal(400, "Say which session, as in `/api/traces?session=<uuid>`");
    return { traces: (await listSession(db, team.id, session)).map(show) };
  });

  app.get<{ Params: { id: string } }>("/api/traces/:id", async (request) => {
    const team = await requireTeam(options, request);

    // Both the ID in the reply and the one in its header work.
    const { success, data: id } = z.uuid().safeParse(request.params.id.replace("chatcmpl-", ""));
    const trace = success && (await findTrace(db, team.id, id));
    if (!trace) {
      throw refusal(404, "Your team has no request with this ID. A new one takes about a second");
    }
    return show(trace);
  });
  done();
};

export function show(trace: NonNullable<Awaited<ReturnType<typeof findTrace>>>) {
  return {
    id: trace.id,
    started_at: trace.startedAt,
    session: trace.session,
    requested_model: trace.requestedModel,
    route: trace.route,
    ab_test: trace.abTest,
    ab_option: trace.abOption,
    prompt: trace.prompt,
    prompt_version: trace.promptVersion,
    attempts: (trace.attempts ?? []).map((attempt) => ({
      provider: attempt.provider,
      model: attempt.model,
      reason: attempt.reason,
      purpose: attempt.purpose ?? "answer",
      error: attempt.error ?? null,
      duration_ms: attempt.durationMs,
      cost_inr: inRupees(attempt.costMicroInr),
      cost_estimated: attempt.estimated ?? false,
    })),
    provider: trace.provider,
    model: trace.model,
    stream: trace.stream,
    status: trace.status,
    error: trace.error,
    duration_ms: trace.durationMs,
    first_token_ms: trace.firstTokenMs,
    prompt_tokens: trace.promptTokens,
    completion_tokens: trace.completionTokens,
    cost_inr: inRupees(trace.costMicroInr),
    cache: trace.cache,
  };
}

/** Zero is a cost. Only a missing one is unknown. */
const inRupees = (micros?: number | null) => (micros == null ? null : toRupees(micros));
