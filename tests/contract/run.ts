import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { parseArgs } from "node:util";
import { createTestDatabase } from "@tomato/db/testing";
import { createTestQueue } from "@tomato/shared/testing";
import { startVitest } from "vitest/node";
import { loadModels } from "../../apps/embedder/src/models.ts";
import { realProviders } from "../../apps/gateway/src/providers.ts";
import { createMockProvider } from "../../apps/mock-provider/src/server.ts";
import { startStack } from "../../scripts/stack.ts";
import { ScoreReporter } from "./score.ts";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { model: { type: "string" }, retry: { type: "string", default: "0" } },
});
const [target, ...areas] = positionals;
if (!target) {
  console.error(
    "Usage: pnpm contract <url | local | real | fake | openai> [area...] [--model x] [--retry n]",
  );
  process.exit(2);
}

if (target === "openai") {
  // Checks the tests themselves: if OpenAI fails one, the test is wrong.
  if (!process.env.OPENAI_API_KEY) throw new Error("Set OPENAI_API_KEY in .env");
  await run("https://api.openai.com", ["gateway"], {
    CONTRACT_KEY: process.env.OPENAI_API_KEY,
    // This model accepts tools only with reasoning switched off.
    CONTRACT_PARAMS: JSON.stringify({ model: "gpt-6-luna", reasoning_effort: "none" }),
  });
} else if (target === "fake") {
  const key = randomUUID();
  const server = createMockProvider(key);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const { port } = server.address() as AddressInfo;
  await run(`http://127.0.0.1:${port}`, ["gateway"], { CONTRACT_KEY: key });
  server.close();
  server.closeAllConnections();
} else if (target === "local" || target === "real") {
  // Everything in this repo, with a database that is deleted afterwards. "real" costs money.
  const providers = target === "real" ? realProviders(process.env) : undefined;
  const [database, queue, models] = await Promise.all([
    createTestDatabase(),
    createTestQueue(),
    loadModels(),
  ]);
  const stack = await startStack(database.db, {
    ...{ queue: queue.address, providers, models, agentModel: values.model },
  });
  await run(stack.url, areas);
  await stack.close();
  await Promise.all([database.drop(), queue.drop()]);
} else {
  await run(target.replace(/\/+$/, "").replace(/\/v1$/, ""), areas);
}

async function run(url: string, areas: string[], env: Record<string, string> = {}) {
  // Without this, a wrong address would look like a gateway that fails every test.
  try {
    await fetch(url);
  } catch {
    console.error(`Nothing answers at ${url}`);
    process.exit(2);
  }

  const params = values.model && { CONTRACT_PARAMS: JSON.stringify({ model: values.model }) };
  const names = { CONTRACT_URL: url, CONTRACT_AREAS: areas.join(" ") };
  Object.assign(process.env, { ...names, ...params, ...env });
  const vitest = await startVitest(areas, {
    config: `${import.meta.dirname}/vitest.config.ts`,
    watch: false,
    // Real models misspell a word now and then.
    retry: Number(values.retry),
    reporters: ["default", new ScoreReporter()],
  });
  await vitest.close();
}
