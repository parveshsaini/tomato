import { countCacheResults, sumSpend } from "@tomato/db";
import { toRupees } from "@tomato/shared/money";
import { startOfMonth } from "@tomato/shared/period";
import type { FastifyPluginCallback } from "fastify";
import { type Options, requireTeam } from "./team.ts";

/** Shows a team what it has used this month, and what it may use. */
export const usage: FastifyPluginCallback<Options> = (app, options, done) => {
  const { db } = options;
  app.get("/api/usage", async (request) => {
    const { id, budgetMicroInr, budgetTokens } = await requireTeam(options, request);
    const since = startOfMonth(new Date());
    const [{ microInr, tokens }, { hits, misses }] = await Promise.all([
      sumSpend(db, id, since),
      countCacheResults(db, id, since),
    ]);
    return {
      since,
      spent_inr: toRupees(microInr),
      budget_inr: budgetMicroInr === null ? null : toRupees(budgetMicroInr),
      tokens,
      budget_tokens: budgetTokens,
      // Requests that never looked for a saved answer are in neither number.
      cache: { hits, misses, hit_rate: hits + misses > 0 ? hits / (hits + misses) : null },
    };
  });
  done();
};
