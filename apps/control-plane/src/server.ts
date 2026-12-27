import type { Database } from "@tomato/db";
import { cleanLog } from "@tomato/guardrails/clean-log";
import fastify, { type FastifyError } from "fastify";
import { abTests } from "./ab-tests.ts";
import { admin } from "./admin.ts";
import { evalHooks } from "./eval-hooks.ts";
import { evals } from "./evals.ts";
import { mcp } from "./mcp.ts";
import { page } from "./page.ts";
import { prompts } from "./prompts.ts";
import { routes } from "./routes.ts";
import { teams } from "./teams.ts";
import { traces } from "./traces.ts";
import { usage } from "./usage.ts";

type Options = {
  db: Database;
  /** Lets anyone create test teams, without logging in. */
  evalHooksEnabled: boolean;
  /** For the admin screens. Without one, nobody can log in. */
  adminPassword?: string;
  /** Lets everyone use the admin screens and the MCP server, without a password. For a demo. */
  open?: boolean;
  /** The refund agent's key, which nobody may take back. */
  agentKey?: string;
  logger?: boolean;
};

export function createControlPlane({ db, logger = false, ...options }: Options) {
  const { evalHooksEnabled, adminPassword: password, open, agentKey } = options;
  const access = { db, password, open };
  const app = fastify({ logger: logger && cleanLog });

  app.setErrorHandler((error: FastifyError, request, reply) => {
    if (error.statusCode && error.statusCode < 500) return reply.send(error);
    // Not the caller's mistake. The message can hold a whole SQL query, so only our log gets it.
    request.log.error(error);
    return reply.status(500).send(new Error("Something went wrong on our side"));
  });

  // Only says that this process runs, as in the gateway.
  app.get("/health", () => ({ status: "ok" }));

  app.register(page);
  app.register(admin, access);
  app.register(teams, { ...access, agentKey });
  for (const part of [mcp, traces, routes, abTests, prompts, evals, usage]) {
    app.register(part, access);
  }
  if (evalHooksEnabled) app.register(evalHooks, { db });
  return app;
}
