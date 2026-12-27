import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import {
  type Database,
  findAnyTrace,
  listTeams,
  listTraces,
  outcomes,
  readStats,
  type Stats,
} from "@tomato/db";
import { readAnyBodyAsJson } from "@tomato/shared/json-body";
import { toRupees } from "@tomato/shared/money";
import type { FastifyPluginCallback, FastifyRequest } from "fastify";
import { z } from "zod";
import { periodNames, periods, readPeriod } from "./periods.ts";
import { refusal } from "./team.ts";
import { show } from "./traces.ts";

const cookie = "tomato_admin";

/** How long a login lasts. */
const hours = 12;

const hash = (text: string) => createHash("sha256").update(text).digest();

/** Compares without telling by its speed how much was right. */
const same = (a: string, b: string) => timingSafeEqual(hash(a), hash(b));

/** Signed with the password itself. So a new password ends every login, and there is one secret. */
const sign = (password: string, until: number) =>
  createHmac("sha256", hash(password)).update(`admin until ${until}`).digest("base64url");

/** Whether the request comes from someone who logged in with the password. */
export function isAdmin(request: FastifyRequest, password: string | undefined) {
  if (!password) return false;
  const [, until = "", signature = ""] =
    new RegExp(`(?:^|;\\s*)${cookie}=(\\d+)\\.([\\w-]+)`).exec(request.headers.cookie ?? "") ?? [];
  return Number(until) > Date.now() && same(signature, sign(password, Number(until)));
}

const wantedStats = z.object({
  period: z.enum(periodNames).default("today"),
  team: z.union([z.literal("test"), z.uuid()]).optional(),
});

const wantedTraces = wantedStats.extend({
  outcome: z.enum(outcomes).optional(),
  session: z.uuid().optional(),
  /** Shows what came before this moment. For the next page. */
  before: z.coerce.date().optional(),
});

const pageLength = 50;

type Options = { db: Database; password: string | undefined };

/** What only the people who run Tomato see: all teams together. */
export const admin: FastifyPluginCallback<Options> = (app, { db, password }, done) => {
  readAnyBodyAsJson(app);

  app.post("/api/admin/login", (request, reply) => {
    if (!password) {
      throw refusal(404, "The admin screens are off. Set ADMIN_PASSWORD to switch them on");
    }
    const { data } = z.object({ password: z.string() }).safeParse(request.body);
    if (!data || !same(data.password, password)) throw refusal(401, "That isn't the password");
    const until = Date.now() + hours * 60 * 60 * 1000;
    // Strict, so that no other website can act with our cookie.
    const rules = `Path=/; Max-Age=${hours * 60 * 60}; HttpOnly; SameSite=Strict`;
    const secure = request.headers["x-forwarded-proto"] === "https" ? "; Secure" : "";
    reply.header("set-cookie", `${cookie}=${until}.${sign(password, until)}; ${rules}${secure}`);
    return { ok: true };
  });

  app.post("/api/admin/logout", (_request, reply) => {
    reply.header("set-cookie", `${cookie}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict`);
    return { ok: true };
  });

  app.register((guarded, _options, ready) => {
    guarded.addHook("onRequest", async (request) => {
      if (!isAdmin(request, password)) throw refusal(401, "Log in first");
    });

    guarded.get("/api/admin/teams", async () => ({ teams: await listTeams(db) }));

    guarded.get("/api/admin/stats", async (request) => {
      const { period, team } = read(wantedStats, request.query);
      const { from, to } = readPeriod(period, new Date());
      const { stepMinutes } = periods[period];
      const stats = await readStats(db, { from, to, team }, stepMinutes);
      return { from, to, step_minutes: stepMinutes, ...describe(stats) };
    });

    guarded.get("/api/admin/traces", async (request) => {
      const { period, before, ...wanted } = read(wantedTraces, request.query);
      const { from, to } = readPeriod(period, new Date());
      const filter = { ...wanted, from, to: before && before < to ? before : to };
      const found = await listTraces(db, filter, pageLength);
      return { traces: found.map(showWithTeam), more: found.length === pageLength };
    });

    guarded.get<{ Params: { id: string } }>("/api/admin/traces/:id", async (request) => {
      const { data: id } = z.uuid().safeParse(request.params.id.replace("chatcmpl-", ""));
      const found = id && (await findAnyTrace(db, id));
      if (!found) throw refusal(404, "There is no request with this ID. A new one takes a second");
      return showWithTeam(found);
    });
    ready();
  });
  done();
};

type Found = NonNullable<Awaited<ReturnType<typeof findAnyTrace>>>;

const showWithTeam = ({ trace, team }: Found) => ({
  ...show(trace),
  team: trace.teamId && { id: trace.teamId, name: team?.name ?? null, is_test: team?.isTest },
});

type Row = Stats["totals"];

/** In rupees, and in the way our other addresses write names. */
const numbers = (row: Row) => ({
  requests: row.requests,
  answered: row.answered,
  failed: row.failed,
  refused: row.refused,
  rescued: row.rescued,
  // Only ours. What we refuse, such as a request over the limit, works as it should.
  error_rate: row.requests > 0 ? row.failed / row.requests : null,
  cache: {
    hits: row.cacheHits,
    misses: row.cacheMisses,
    hit_rate:
      row.cacheHits + row.cacheMisses > 0
        ? row.cacheHits / (row.cacheHits + row.cacheMisses)
        : null,
  },
  p50_ms: row.p50Ms,
  p95_ms: row.p95Ms,
  first_token_p50_ms: row.firstTokenP50Ms,
  first_token_p95_ms: row.firstTokenP95Ms,
  spent_inr: toRupees(row.microInr),
  tokens: row.tokens,
});

export function describe({ totals, steps, teams, models, reasons }: Stats) {
  return {
    totals: numbers(totals),
    steps: steps.map(({ at, ...row }) => ({ at, ...numbers(row) })),
    teams: teams.map(({ id, name, isTest, budget, ...row }) => ({
      ...{ id, name, is_test: isTest, budget_inr: budget === null ? null : toRupees(budget) },
      ...numbers(row),
    })),
    models: models.map(({ p50Ms, p95Ms, microInr, ...one }) => ({
      ...{ ...one, p50_ms: p50Ms, p95_ms: p95Ms, spent_inr: toRupees(microInr) },
    })),
    reasons,
  };
}

function read<T>(schema: z.ZodType<T>, value: unknown) {
  const { success, data, error } = schema.safeParse(value);
  if (!success) throw refusal(400, z.prettifyError(error));
  return data;
}
