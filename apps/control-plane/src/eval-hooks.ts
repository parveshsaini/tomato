import { createTeam, type Database } from "@tomato/db";
import { readAnyBodyAsJson } from "@tomato/shared/json-body";
import { providers } from "@tomato/shared/providers";
import type { FastifyPluginCallback } from "fastify";
import { prettifyError, z } from "zod";
import { inMicros, limits, topics } from "./input.ts";

// Missing and null both mean "no limit". Zero means "nothing allowed", so never test for truth.
export const teamSettings = z
  .object({
    rpm: limits.rpm.nullish(),
    budget_inr: limits.budget_inr.nullish(),
    blocked_topics: topics.nullish(),
  })
  .nullish();

/** Lets an outside test create its own teams. Anyone can call these, so they can be switched off. */
export const evalHooks: FastifyPluginCallback<{ db: Database }> = (app, { db }, done) => {
  readAnyBodyAsJson(app);

  app.post("/api/eval/team", async (request) => {
    const { success, data: settings, error } = teamSettings.safeParse(request.body);
    if (!success) throw Object.assign(new Error(prettifyError(error)), { statusCode: 400 });

    const key = await createTeam(db, {
      isTest: true,
      requestsPerMinute: settings?.rpm,
      budgetMicroInr: inMicros(settings?.budget_inr),
      blockedTopics: settings?.blocked_topics ?? [],
    });
    return { api_key: key };
  });

  app.get("/api/eval/providers", () => ({ providers }));
  done();
};
