// Asks the 38 cases with both versions of the prompt and each model, and prints who did best.
// pnpm --filter @tomato/refund-agent evals [model...]
import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { firstPrompt, promptName } from "../src/tomato.ts";
import { dataset } from "./cases.ts";
import { secondPrompt } from "./second-prompt.ts";

const { TOMATO_URL = "http://localhost:3000", AGENT_API_KEY } = process.env;
if (!AGENT_API_KEY) throw new Error("Set AGENT_API_KEY in .env, the same as for the agent");
const named = process.argv.slice(2);
const models = named.length > 0 ? named : ["gpt-6-luna", "claude-haiku-5-5"];
const datasetName = "refund-cases";

async function call(path: string, body?: object) {
  const response = await fetch(`${TOMATO_URL}/api${path}`, {
    method: body ? "POST" : "GET",
    headers: { authorization: `Bearer ${AGENT_API_KEY}`, "content-type": "application/json" },
    body: body && JSON.stringify(body),
  });
  if (response.status === 404 && !body) return undefined;
  if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`);
  return response.json();
}

const run = z.object({
  finished_at: z.string().nullable(),
  cases: z.number(),
  results: z.array(
    z.object({
      ...{ version: z.number(), model: z.string() },
      ...{ judged: z.number(), passed: z.number(), errors: z.number() },
      ...{ accuracy: z.number().nullable(), p50_ms: z.number().nullable() },
      ...{ p95_ms: z.number().nullable(), cost_inr: z.number() },
    }),
  ),
  answers: z.array(
    z.object({
      ...{ case: z.string(), version: z.number(), model: z.string() },
      ...{ passed: z.boolean().nullable(), output: z.string().nullable() },
      error: z.string().nullable(),
    }),
  ),
});

/** The version with this text. Saves it first if there is none, but doesn't make it live. */
async function versionOf(text: string): Promise<number> {
  const saved = z.object({
    versions: z.array(z.object({ version: z.number(), text: z.string() })),
  });
  const { versions } = saved.parse((await call(`/prompts/${promptName}`)) ?? { versions: [] });
  const found = versions.find((one) => one.text === text);
  if (found) return found.version;
  return z
    .object({ version: z.number() })
    .parse(await call(`/prompts/${promptName}/versions`, { text })).version;
}

// The hours since a delivery are the same for every new shop, so only a real change differs.
const {
  name: _name,
  version: _version,
  ...before
} = (await call(`/datasets/${datasetName}`)) ?? {};
if (!isDeepStrictEqual(before, JSON.parse(JSON.stringify(dataset)))) {
  await call(`/datasets/${datasetName}/versions`, dataset);
}
const versions = [await versionOf(firstPrompt), await versionOf(secondPrompt)];
const { id } = await call("/evals", { dataset: datasetName, prompt: promptName, versions, models });
console.log(`Started ${id}, for versions ${versions.join(" and ")} with ${models.join(" and ")}`);

let state = run.parse(await call(`/evals/${id}`));
while (!state.finished_at) {
  await sleep(2000);
  state = run.parse(await call(`/evals/${id}`));
}
// The last traces take a moment.
await sleep(2000);
state = run.parse(await call(`/evals/${id}`));

console.table(
  state.results.map(({ accuracy, cost_inr, ...one }) => ({
    ...one,
    accuracy: accuracy === null ? "-" : `${(accuracy * 100).toFixed(1)}%`,
    cost: `₹${cost_inr.toFixed(4)}`,
  })),
);
for (const { case: name, version, model, passed, output, error } of state.answers) {
  if (!passed) console.log(`✗ ${name} | v${version} | ${model}\n  ${error ?? output}`);
}
