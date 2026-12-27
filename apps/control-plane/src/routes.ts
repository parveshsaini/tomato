import { policies, saveRoute } from "@tomato/db";
import { readAnyBodyAsJson } from "@tomato/shared/json-body";
import type { FastifyPluginCallback } from "fastify";
import { prettifyError, z } from "zod";
import { safeName } from "./input.ts";
import { type Options, refusal, requireTeam } from "./team.ts";

// The gateway reads all of a team's routes with every request.
const maxRoutes = 50;

export const route = z.object({
  // The gateway redacts the names that callers send, so it would never find one with personal data.
  name: safeName,
  policy: z.enum(policies),
});

/** Lets a team choose what each of its routes prefers. Callers use a route's name as the model. */
export const routes: FastifyPluginCallback<Options> = (app, options, done) => {
  const { db } = options;
  readAnyBodyAsJson(app);

  app.get("/api/routes", async (request) => {
    const team = await requireTeam(options, request);
    const all = new Map([["default", "cheapest"], ...team.routes]);
    return { routes: Array.from(all, ([name, policy]) => ({ name, policy })) };
  });

  app.put<{ Params: { name: string } }>("/api/routes/:name", async (request) => {
    const team = await requireTeam(options, request);
    const { success, data, error } = route.safeParse({
      ...Object(request.body),
      name: request.params.name,
    });
    if (!success) throw refusal(400, prettifyError(error));
    if (team.routes.size >= maxRoutes && !team.routes.has(data.name)) {
      throw refusal(400, `A team can have ${maxRoutes} routes`);
    }
    await saveRoute(db, { teamId: team.id, ...data });
    return data;
  });
  done();
};
