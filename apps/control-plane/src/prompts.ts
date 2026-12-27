import { listPrompts, promotePrompt, readPrompt, savePromptVersion } from "@tomato/db";
import { readAnyBodyAsJson } from "@tomato/shared/json-body";
import { brokenPlace, variablesIn } from "@tomato/shared/prompt";
import type { FastifyPluginCallback } from "fastify";
import { prettifyError, z } from "zod";
import { safeName, safeText } from "./input.ts";
import { type Options, refusal, requireTeam } from "./team.ts";

export const newVersion = z.object({
  name: safeName,
  text: safeText.max(50_000).superRefine((text, context) => {
    const broken = brokenPlace(text);
    if (!broken) return;
    const message = `${broken} isn't a variable. Write one as {{customer_name}}, with letters, digits and underscores`;
    context.addIssue({ code: "custom", message });
  }),
});

export const newPromotion = z.object({
  name: safeName,
  version: z.int32().positive(),
  by: safeText.max(100).trim(),
});

type Named = { Params: { name: string } };

/** Lets a team keep its prompts in versions, and choose which one is live. */
export const prompts: FastifyPluginCallback<Options> = (app, options, done) => {
  const { db } = options;
  readAnyBodyAsJson(app);

  app.get("/api/prompts", async (request) => {
    const team = await requireTeam(options, request);
    return { prompts: await listPrompts(db, team.id) };
  });

  app.get<Named>("/api/prompts/:name", async (request) => {
    const team = await requireTeam(options, request);
    const { success, data: name } = safeName.safeParse(request.params.name);
    const { versions, promotions } = success
      ? await readPrompt(db, team.id, name)
      : { versions: [], promotions: [] };
    if (versions.length === 0) throw refusal(404, "Your team has no prompt with this name");
    return {
      name,
      live: promotions[0]?.version ?? null,
      versions: versions.map(({ version, text, createdAt }) => ({
        ...{ version, variables: variablesIn(text), text, created_at: createdAt },
      })),
      promotions: promotions.map(({ version, promotedBy, promotedAt }) => ({
        ...{ version, by: promotedBy, at: promotedAt },
      })),
    };
  });

  app.post<Named>("/api/prompts/:name/versions", async (request) => {
    const team = await requireTeam(options, request);
    const { name, text } = read(newVersion, request);
    const { version } = await savePromptVersion(db, { teamId: team.id, name, text });
    return { name, version, variables: variablesIn(text) };
  });

  // Also the way back: promoting an old version makes it live again.
  app.post<Named>("/api/prompts/:name/promotions", async (request) => {
    const team = await requireTeam(options, request);
    const { name, version, by } = read(newPromotion, request);
    const added = await promotePrompt(db, { teamId: team.id, name, version, promotedBy: by });
    if (!added) throw refusal(404, `Your team's prompt "${name}" has no version ${version}`);
    return { name, version, by, at: added.promotedAt };
  });
  done();
};

/** The name comes from the address, whatever the body says. */
function read<T>(schema: z.ZodType<T>, request: { params: { name: string }; body: unknown }) {
  const { success, data, error } = schema.safeParse({
    ...Object(request.body),
    name: request.params.name,
  });
  if (!success) throw refusal(400, prettifyError(error));
  return data;
}
