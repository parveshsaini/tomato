import { endAbTest, listAbTests, startAbTest } from "@tomato/db";
import { readAnyBodyAsJson } from "@tomato/shared/json-body";
import { toRupees } from "@tomato/shared/money";
import type { FastifyPluginCallback } from "fastify";
import { prettifyError, z } from "zod";
import { safeName } from "./input.ts";
import { type Options, refusal, requireTeam } from "./team.ts";

export const newTest = z
  .object({
    route: safeName.default("default"),
    model_a: safeName,
    model_b: safeName,
    /** How many of a hundred users get model B. With 0 or 100 there is nothing to compare. */
    percent_b: z.int().min(1).max(99).default(50),
  })
  .refine(({ model_a, model_b }) => model_a !== model_b, "Choose two different models");

/** Lets a team split a route between two models, and see which one does better with real requests. */
export const abTests: FastifyPluginCallback<Options> = (app, options, done) => {
  const { db } = options;
  readAnyBodyAsJson(app);

  app.get("/api/ab-tests", async (request) => {
    const team = await requireTeam(options, request);
    return { ab_tests: (await listAbTests(db, team.id)).map(describe) };
  });

  app.post("/api/ab-tests", async (request) => {
    const team = await requireTeam(options, request);
    const { success, data, error } = newTest.safeParse(request.body);
    if (!success) throw refusal(400, prettifyError(error));
    const { route, model_a, model_b, percent_b } = data;
    if (route !== "default" && !team.routes.has(route)) {
      throw refusal(404, `Your team has no route "${route}"`);
    }
    const models = { modelA: model_a, modelB: model_b, percentB: percent_b };
    const started = await startAbTest(db, { teamId: team.id, route, ...models });
    if (!started) throw refusal(409, `The route "${route}" has a test running. End that one first`);
    return { id: started.id, ...data };
  });

  app.post<{ Params: { id: string } }>("/api/ab-tests/:id/end", async (request) => {
    const team = await requireTeam(options, request);
    const { data: id } = z.uuid().safeParse(request.params.id);
    if (!id || !(await endAbTest(db, { teamId: team.id, id }))) {
      throw refusal(404, "Your team has no test with this ID that is still running");
    }
    return { id };
  });
  done();
};

function describe(test: Awaited<ReturnType<typeof listAbTests>>[number]) {
  return {
    id: test.id,
    route: test.route,
    started_at: test.startedAt,
    ended_at: test.endedAt,
    options: test.options.map((one) => ({
      option: one.option,
      model: one.model,
      percent: one.percent,
      requests: one.requests,
      answered: one.answered,
      fell_back: one.fellBack,
      failed: one.failed,
      p50_ms: one.p50Ms,
      p95_ms: one.p95Ms,
      cost_inr_per_answer: one.averageMicroInr === null ? null : toRupees(one.averageMicroInr),
    })),
  };
}
