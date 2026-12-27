import { setTimeout as sleep } from "node:timers/promises";
import {
  claimEvalRun,
  createKey,
  type Database,
  type EvalRun,
  findDataset,
  keepEvalRun,
  leaveEvalRun,
  listEvalResults,
  saveEvalResult,
} from "@tomato/db";
import { redactText } from "@tomato/guardrails/redact";
import { ask } from "./ask.ts";
import { isRight, type Output } from "./grade.ts";

/** Runs at the same time, so that a long one of one team doesn't keep all others waiting. */
const runsAtOnce = 3;

/** Questions of one run at the same time. More would hit the providers' limits, and slow users down. */
const questionsAtOnce = 4;

type Options = {
  db: Database;
  /** Where Tomato is. The runner asks as any customer does. */
  url: string;
  /** Milliseconds between looks for new runs. */
  pause?: number;
};

/** Works on the runs that teams have started, until it is closed. */
export function startEvalRunner({ db, url, pause = 1000 }: Options) {
  const stopping = new AbortController();
  const { signal } = stopping;
  const lanes = Array.from({ length: runsAtOnce }, async () => {
    while (!signal.aborted) {
      try {
        const run = await claimEvalRun(db);
        if (run) await work(run);
        else await rest(pause);
      } catch (error) {
        if (signal.aborted) return;
        console.error("An eval run stopped, and goes on in a minute:", nameOf(error));
        await rest(pause);
      }
    }
  });
  const rest = (ms: number) => sleep(ms, undefined, { signal }).catch(() => {});

  async function work(run: EvalRun) {
    const { id, teamId, dataset, datasetVersion, prompt } = run;
    const found = await findDataset(db, { teamId, name: dataset, version: datasetVersion });
    if (!found) throw new Error("The dataset is missing");
    const { content } = found;

    // The team's own prompts, limits and budget count. We only know its keys as hashes, so we make
    // one more. Without a limit per minute, because we wait for each answer anyway.
    const key = await createKey(db, { teamId, evalRunId: id });
    const done = new Set((await listEvalResults(db, id)).map(nameOfResult));
    const questions = content.cases
      .flatMap((one) =>
        run.promptVersions.flatMap((version) =>
          run.models.map((model) => ({ one, version, model })),
        ),
      )
      .filter(({ one, version, model }) => {
        return !done.has(nameOfResult({ caseName: one.name, promptVersion: version, model }));
      })
      .values();

    const keeping = setInterval(() => {
      keepEvalRun(db, id).catch((error) => console.error("Can't keep a run:", nameOf(error)));
    }, 15_000);
    try {
      const workers = Array.from({ length: questionsAtOnce }, async () => {
        for (const { one, version, model } of questions) {
          const asked = await ask({
            ...{ url, key, runId: id, content, one, model, signal },
            prompt: { name: prompt, version },
          });
          const { requestId, ...came } = asked;
          await saveEvalResult(db, {
            ...{ runId: id, caseName: one.name, promptVersion: version, model, requestId },
            ...("output" in came
              ? { passed: isRight(came.output, one.accept), output: show(came.output) }
              : { error: came.error }),
          });
        }
      });
      await Promise.all(workers);
      await leaveEvalRun(db, id, { finished: true });
    } catch (error) {
      // Somebody else can go on at once, if Postgres is still there. If not, the claim runs out.
      if (signal.aborted) await leaveEvalRun(db, id, { finished: false });
      throw error;
    } finally {
      clearInterval(keeping);
    }
  }

  return {
    async close() {
      stopping.abort();
      await Promise.all(lanes);
    },
  };
}

type ResultName = { caseName: string; promptVersion: number; model: string };

const nameOfResult = ({ caseName, promptVersion, model }: ResultName) =>
  JSON.stringify([caseName, promptVersion, model]);

/** For people to read. Redacted, because a model can make up a phone number. */
function show({ text, calls }: Output) {
  const did = calls.map((call) => `${call.name}(${JSON.stringify(call.arguments)})`);
  // Postgres can't store a null character.
  return redactText([...did, text].join("\n").trim())
    .replaceAll("\0", "")
    .slice(0, 2000);
}

/** Without the message. Drizzle's repeats the whole query, and with it the answer. */
const nameOf = (error: unknown) => {
  const { cause = error } = Object(error);
  return cause instanceof Error ? cause.message : "unknown";
};
