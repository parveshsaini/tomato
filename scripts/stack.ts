import { randomBytes, randomUUID } from "node:crypto";
import { createServer, request as sendRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { pipeline } from "node:stream";
import { type Database, ensureTeam } from "@tomato/db";
import { openTraceQueue, type QueueAddress } from "@tomato/shared/trace-queue";
import { agentTeam } from "../apps/control-plane/src/agent-team.ts";
import { createControlPlane } from "../apps/control-plane/src/server.ts";
import type { Models } from "../apps/embedder/src/models.ts";
import { createEmbedder } from "../apps/embedder/src/server.ts";
import { startEvalRunner } from "../apps/eval-runner/src/runner.ts";
import { openBreakers } from "../apps/gateway/src/breaker.ts";
import { openCache } from "../apps/gateway/src/cache.ts";
import { openLimits } from "../apps/gateway/src/limits.ts";
import { fakeProviders, type RankedProvider } from "../apps/gateway/src/providers.ts";
import { createGateway } from "../apps/gateway/src/server.ts";
import { readMoneySettings } from "../apps/gateway/src/settings.ts";
import { createMockProvider } from "../apps/mock-provider/src/server.ts";
import { createAgent } from "../apps/refund-agent/src/server.ts";
import { startSpendWorker, startTraceWorker } from "../apps/trace-worker/src/worker.ts";

const host = "127.0.0.1";

type Options = {
  queue: QueueAddress;
  port?: number;
  logger?: boolean;
  providers?: RankedProvider[];
  /** What the cache compares questions with. Without them, it only knows the exact same question. */
  models?: Models;
  /** The refund agent's own. A new one each time makes it forget which prompt is live. */
  agentKey?: string;
  /** For the admin screens. */
  adminPassword?: string;
  /** Opens them to everyone, without a password. */
  open?: boolean;
  /** What the refund agent asks for. Without it, Tomato chooses. */
  agentModel?: string;
};

/**
 * Runs every service in this process, behind one address as in production. Uses the fake LLM unless
 * given other providers.
 */
export async function startStack(db: Database, options: Options) {
  const { queue, port = 0, logger = false, models, agentModel, adminPassword, open } = options;
  const { agentKey = randomBytes(32).toString("hex") } = options;
  const apiKey = randomUUID();
  const mock = createMockProvider(apiKey);
  await new Promise<void>((ready) => mock.listen(0, host, ready));
  const { providers = fakeProviders(`${urlOf(mock.address())}/v1`, apiKey) } = options;

  const embedder = createEmbedder(models ?? { embed: noModels, compare: noModels });
  await embedder.listen({ port: 0, host });
  const embedderUrl = urlOf(embedder.server.address());
  // More patient than on the server. Here, one process does everything, often beside the tests.
  const patience = { find: 1000, embed: 1000, compare: 1000 };
  const cache = openCache({ db, embedderUrl, timeLimits: patience });

  const traces = openTraceQueue(queue);
  // Under other names in tests, so that each run has a Redis of its own.
  const nameOf = (what: string) => queue.name && `${queue.name}:${what}`;
  const breakers = openBreakers({ url: queue.url, name: nameOf("breaker") });
  const { usdToInr, dailyCapMicroInr } = readMoneySettings(process.env);
  const spend = { url: queue.url, name: nameOf("spend") };
  const limits = openLimits({
    ...{ db, dailyCapMicroInr, url: queue.url, name: nameOf("limits"), queue: spend.name },
  });
  const workers = [startTraceWorker({ db, queue }), startSpendWorker({ db, queue: spend })];
  const services = { db, providers, traces, breakers, limits, cache, usdToInr, logger };
  const gateway = createGateway(services);
  const controlPlane = createControlPlane({
    ...{ db, evalHooksEnabled: true, adminPassword, open, agentKey, logger },
  });
  await ensureTeam(db, agentKey, agentTeam);
  await Promise.all([gateway.listen({ port: 0, host }), controlPlane.listen({ port: 0, host })]);

  const front = createServer((request, response) => {
    const { method, headers, url = "/" } = request;
    const app = url.startsWith("/v1/") ? gateway : /^\/agent\b/.test(url) ? agent : controlPlane;
    const onward = sendRequest(urlOf(app.server.address()) + url, { method, headers }, (reply) => {
      response.writeHead(reply.statusCode ?? 502, reply.headers);
      pipeline(reply, response, () => {});
    });
    // A caller who leaves must be noticed behind us, and a service that fails in front of us.
    response.on("close", () => onward.destroy());
    pipeline(request, onward, (error) => error && response.destroy());
  });
  await new Promise<void>((ready) => front.listen(port, host, ready));
  // Comes in through the front door, as any customer does.
  const agent = createAgent({
    ...{ url: urlOf(front.address()), apiKey: agentKey, model: agentModel, logger },
  });
  await agent.listen({ port: 0, host });
  const evalRunner = startEvalRunner({ db, url: urlOf(front.address()), pause: 200 });

  return {
    url: urlOf(front.address()),
    async close() {
      await evalRunner.close();
      front.close();
      front.closeAllConnections();
      await agent.close();
      await Promise.all([gateway.close(), controlPlane.close()]);
      breakers.close();
      await Promise.all([traces, limits, cache, ...workers].map((service) => service.close()));
      await embedder.close();
      mock.close();
      mock.closeAllConnections();
    },
  };
}

async function noModels(): Promise<never> {
  throw new Error("The models aren't loaded");
}

function urlOf(address: AddressInfo | string | null) {
  return `http://${host}:${(address as AddressInfo).port}`;
}
