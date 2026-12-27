import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import {
  type Database,
  findAnyTrace,
  listTeams,
  listTraces,
  outcomes,
  readStats,
} from "@tomato/db";
import { readBearer } from "@tomato/shared/bearer";
import { readAnyBodyAsJson } from "@tomato/shared/json-body";
import { toRupees } from "@tomato/shared/money";
import { startOfMonth } from "@tomato/shared/period";
import type { FastifyBaseLogger, FastifyPluginCallback } from "fastify";
import { z } from "zod";
import { describe, showWithTeam } from "./admin.ts";
import { readToken, same } from "./login.ts";
import { periodNames, periods, readPeriod } from "./periods.ts";
import { type Options, refusal } from "./team.ts";

/** More would fill the assistant's memory with teams that hardly do anything. */
const mostTeams = 20;

const period = z
  .enum(periodNames)
  .default("today")
  .describe("Days begin at midnight in India. The last days include today");
const team = z
  .string()
  .optional()
  .describe("The name or ID of a team, or `test` for all those that outside tests made");

/**
 * Lets an AI assistant answer questions about the platform, over MCP. It can only read, and what was
 * said in a request is nowhere in its answers, because we don't record it.
 */
export const mcp: FastifyPluginCallback<Options> = (app, { db, password, open }, done) => {
  readAnyBodyAsJson(app);
  // Each request gets a server of its own, so nothing is kept between them.
  const handler = createMcpHandler(() => createServer(db, app.log), { logger: app.log });
  app.addHook("onClose", () => handler.close());

  app.all("/mcp", (request, reply) => {
    const token = readBearer(request.headers.authorization);
    if (!open && (!password || !token || !same(token, readToken(password)))) {
      reply.header("www-authenticate", "Bearer");
      throw refusal(401, "Send the token from the dashboard as `Authorization: Bearer <token>`");
    }
    const headers = new Headers();
    for (const [name, value] of Object.entries(request.headers)) headers.set(name, String(value));
    const { method, body } = request;
    // Only its path counts, but a web request needs a whole address.
    const asked = new Request("http://tomato/mcp", { method, headers });
    return handler.fetch(asked, { parsedBody: body });
  });
  done();
};

function createServer(db: Database, log: FastifyBaseLogger) {
  const server = new McpServer({ name: "tomato", version: "1.0.0" });

  function tool<T extends z.ZodObject>(
    name: string,
    title: string,
    description: string,
    inputSchema: T,
    answer: (wanted: z.infer<T>) => Promise<unknown>,
  ) {
    const annotations = { readOnlyHint: true, openWorldHint: false };
    const config = { title, description, inputSchema, annotations };
    server.registerTool<z.ZodObject, z.ZodObject>(name, config, async (wanted) => {
      try {
        return say(JSON.stringify(await answer(wanted as z.infer<T>)));
      } catch (error) {
        if (error instanceof WrongQuestion) return { ...say(error.message), isError: true };
        // It can hold a whole SQL query, so only our log gets it.
        log.error(error);
        return { ...say("Something went wrong on our side"), isError: true };
      }
    });
  }

  tool(
    "read_numbers",
    "Numbers of the platform",
    `Requests, error rate, speed, saved answers and spend in rupees: in total, for each team, and for each model. The team that spent the most comes first. They are the same numbers as on the dashboard.`,
    z.object({ period, team }),
    async (wanted) => {
      const { from, to } = readPeriod(wanted.period, new Date());
      const filter = { from, to, team: await findTeamId(db, wanted.team) };
      const { totals, teams, models, reasons } = describe(
        await readStats(db, filter, periods[wanted.period].stepMinutes),
      );
      return {
        ...{ from, to, totals, models },
        teams: teams.slice(0, mostTeams).map((one) => ({ ...one, name: nameOf(one) })),
        teams_left_out: Math.max(0, teams.length - mostTeams),
        why_requests_were_not_answered: reasons,
      };
    },
  );

  tool(
    "list_teams",
    "Teams and their budgets",
    "Every team with its monthly budgets and what it has spent this month, in rupees. Null means no limit. Leaves out the teams of outside tests.",
    z.object({}),
    async () => {
      const since = startOfMonth(new Date());
      const teams = await listTeams(db, since);
      return {
        since,
        teams: teams.map(({ id, name, budgetMicroInr, budgetTokens, spentMicroInr }) => ({
          ...{ id, name, budget_tokens: budgetTokens, spent_inr: toRupees(spentMicroInr) },
          budget_inr: budgetMicroInr === null ? null : toRupees(budgetMicroInr),
        })),
      };
    },
  );

  tool(
    "list_requests",
    "Requests",
    "Single requests, the newest first: who answered, how long it took, what it cost, and why it failed. Never what was said, because that isn't recorded.",
    z.object({
      ...{ period, team },
      outcome: z
        .enum(outcomes)
        .optional()
        .describe(
          "`rescued` means that another provider answered after one failed, and `saved` that the answer came from the cache",
        ),
      limit: z.int().min(1).max(50).default(10),
    }),
    async ({ limit, outcome, ...wanted }) => {
      const { from, to } = readPeriod(wanted.period, new Date());
      const filter = { from, to, outcome, team: await findTeamId(db, wanted.team) };
      return { requests: (await listTraces(db, filter, limit)).map(showSafely) };
    },
  );

  tool(
    "read_request",
    "One request",
    "Everything that is recorded about one request, by its ID. Among it who was asked, in which order, and what went wrong.",
    z.object({ id: z.string() }),
    async (wanted) => {
      const { data: id } = z.uuid().safeParse(wanted.id.replace("chatcmpl-", ""));
      const found = id && (await findAnyTrace(db, id));
      if (!found) throw new WrongQuestion("There is no request with this ID");
      return showSafely(found);
    },
  );
  return server;
}

/** The assistant can correct it, so it gets the reason. */
class WrongQuestion extends Error {}

const say = (text: string) => ({ content: [{ type: "text" as const, text }] });

/**
 * Without the model that was asked for, the only text that a caller can choose freely. It could hold
 * instructions for the assistant.
 */
function showSafely(found: Parameters<typeof showWithTeam>[0]) {
  const { requested_model: _, ...trace } = showWithTeam(found);
  return trace;
}

type Named = { id: string | null; name: string | null; is_test: boolean };

const nameOf = ({ id, name, is_test }: Named) =>
  name ??
  (id ? `${is_test ? "Test team" : "Team"} ${id.slice(0, 6)}` : "Requests with a wrong key");

async function findTeamId(db: Database, wanted: string | undefined) {
  if (!wanted || wanted === "test" || z.uuid().safeParse(wanted).success)
    return wanted || undefined;
  const teams = await listTeams(db, new Date());
  const found = teams.find(({ name }) => name?.toLowerCase() === wanted.toLowerCase());
  if (found) return found.id;
  const names = teams.flatMap(({ name }) => name ?? []).join(", ");
  throw new WrongQuestion(`There is no team "${wanted}". These exist: ${names}`);
}
