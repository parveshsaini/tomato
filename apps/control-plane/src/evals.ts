import {
  countOpenRuns,
  type EvalRun,
  findDataset,
  findEvalRun,
  findPromptVersion,
  listDatasets,
  listEvalResults,
  listEvalRuns,
  saveDatasetVersion,
  startEvalRun,
} from "@tomato/db";
import { redactAll } from "@tomato/guardrails/redact";
import { dataset } from "@tomato/shared/dataset";
import { readAnyBodyAsJson } from "@tomato/shared/json-body";
import { toRupees } from "@tomato/shared/money";
import type { FastifyPluginCallback } from "fastify";
import { prettifyError, z } from "zod";
import { safeName } from "./input.ts";
import { type Options, refusal, requireTeam } from "./team.ts";

/** Each answer costs the team money, and all teams share the runner. */
const maxAnswers = 1000;
const maxOpenRuns = 3;

/** Each of them once. */
const some = <T>(one: z.ZodType<T>) =>
  z
    .array(one)
    .min(1)
    .max(10)
    .transform((all) => [...new Set(all)]);

export const newRun = z.object({
  dataset: safeName,
  /** The newest, if it is missing. */
  dataset_version: z.int32().positive().optional(),
  prompt: safeName,
  versions: some(z.int32().positive()),
  models: some(safeName),
});

type Named = { Params: { name: string } };

/** Lets a team find out which version of a prompt and which model answers best. */
export const evals: FastifyPluginCallback<Options> = (app, options, done) => {
  const { db } = options;
  readAnyBodyAsJson(app);

  app.get("/api/datasets", async (request) => {
    const team = await requireTeam(options, request);
    return { datasets: await listDatasets(db, team.id) };
  });

  app.get<Named>("/api/datasets/:name", async (request) => {
    const team = await requireTeam(options, request);
    const { data: name } = safeName.safeParse(request.params.name);
    const found = name && (await findDataset(db, { teamId: team.id, name }));
    if (!found) throw refusal(404, "Your team has no dataset with this name");
    return { name, version: found.version, ...found.content };
  });

  app.post<Named>("/api/datasets/:name/versions", async (request) => {
    const team = await requireTeam(options, request);
    const name = read(safeName, request.params.name);
    const content = read(dataset, request.body);
    const text = JSON.stringify(content);
    if (text.includes("\\u0000")) throw refusal(400, "Postgres can't store a null character");
    if (JSON.stringify(redactAll(content)) !== text) {
      throw refusal(
        400,
        "This holds what looks like a phone number, an email address, an Aadhaar number or a PAN",
      );
    }
    const { version } = await saveDatasetVersion(db, { teamId: team.id, name, content });
    return { name, version, cases: content.cases.length };
  });

  app.get("/api/evals", async (request) => {
    const team = await requireTeam(options, request);
    return { evals: (await listEvalRuns(db, team.id)).map(describe) };
  });

  app.post("/api/evals", async (request) => {
    const team = await requireTeam(options, request);
    const { versions, models, ...wanted } = read(newRun, request.body);
    const { prompt } = wanted;
    const place = { teamId: team.id, name: wanted.dataset, version: wanted.dataset_version };
    const found = await findDataset(db, place);
    if (!found) throw refusal(404, `Your team has no such dataset "${wanted.dataset}"`);
    for (const version of versions) {
      if (!(await findPromptVersion(db, { teamId: team.id, name: prompt, version }))) {
        throw refusal(404, `Your team's prompt "${prompt}" has no version ${version}`);
      }
    }
    const answers = found.content.cases.length * versions.length * models.length;
    if (answers > maxAnswers) {
      throw refusal(400, `This would take ${answers} answers. A run can have ${maxAnswers}`);
    }
    if ((await countOpenRuns(db, team.id)) >= maxOpenRuns) {
      throw refusal(409, `Your team has ${maxOpenRuns} runs that aren't finished yet`);
    }
    const { id } = await startEvalRun(db, {
      ...{ teamId: team.id, dataset: wanted.dataset, datasetVersion: found.version },
      ...{ prompt, promptVersions: versions, models },
    });
    return { id, answers };
  });

  app.get<{ Params: { id: string } }>("/api/evals/:id", async (request) => {
    const team = await requireTeam(options, request);
    const { data: id } = z.uuid().safeParse(request.params.id);
    const run = id && (await findEvalRun(db, team.id, id));
    if (!run) throw refusal(404, "Your team has no run with this ID");
    const place = { teamId: team.id, name: run.dataset, version: run.datasetVersion };
    const [answers, found] = await Promise.all([listEvalResults(db, id), findDataset(db, place)]);
    return {
      ...describe(run),
      cases: found?.content.cases.length ?? 0,
      results: run.promptVersions.flatMap((version) =>
        run.models.map((model) => ({
          ...{ version, model },
          ...sumUp(answers.filter((one) => one.promptVersion === version && one.model === model)),
        })),
      ),
      answers: answers.map((one) => ({
        ...{ case: one.caseName, version: one.promptVersion, model: one.model },
        ...{ passed: one.passed, output: one.output, error: one.error, request_id: one.requestId },
      })),
    };
  });
  done();
};

function describe(run: EvalRun) {
  return {
    id: run.id,
    dataset: run.dataset,
    dataset_version: run.datasetVersion,
    prompt: run.prompt,
    versions: run.promptVersions,
    models: run.models,
    started_at: run.createdAt,
    finished_at: run.finishedAt,
  };
}

type Answer = Awaited<ReturnType<typeof listEvalResults>>[number];

/** One version with one model. */
function sumUp(answers: Answer[]) {
  const judged = answers.filter(({ passed }) => passed !== null);
  const passed = judged.filter((one) => one.passed).length;
  const times = judged.flatMap(({ durationMs }) => durationMs ?? []).sort((a, b) => a - b);
  // The smallest one that so many of a hundred don't exceed.
  const percentile = (percent: number) =>
    times[Math.ceil((percent / 100) * times.length) - 1] ?? null;
  const cost = answers.reduce((sum, { costMicroInr }) => sum + (costMicroInr ?? 0), 0);
  return {
    judged: judged.length,
    passed,
    // Without an answer there is nothing to judge, so these don't count as wrong.
    errors: answers.length - judged.length,
    accuracy: judged.length > 0 ? passed / judged.length : null,
    p50_ms: percentile(50),
    p95_ms: percentile(95),
    cost_inr: toRupees(cost),
  };
}

function read<T>(schema: z.ZodType<T>, value: unknown) {
  const { success, data, error } = schema.safeParse(value);
  if (!success) throw refusal(400, prettifyError(error));
  return data;
}
