import {
  changeKey,
  changeTeam,
  createKey,
  createTeam,
  deleteKey,
  findTeam,
  listKeys,
  listTeams,
} from "@tomato/db";
import { readAnyBodyAsJson } from "@tomato/shared/json-body";
import { toRupees } from "@tomato/shared/money";
import { startOfMonth } from "@tomato/shared/period";
import type { FastifyPluginCallback } from "fastify";
import { prettifyError, z } from "zod";
import { inMicros, limits, safeText, topics } from "./input.ts";
import { isAdmin } from "./login.ts";
import { findNamedTeam, type Options, refusal } from "./team.ts";

const label = safeText.max(60).trim();

export const newTeam = z.object({
  name: label,
  rpm: limits.rpm.nullish(),
  budget_inr: limits.budget_inr.nullish(),
  budget_tokens: limits.budget_tokens.nullish(),
});

export const teamChange = z.object({
  name: label.optional(),
  budget_inr: limits.budget_inr.nullable().optional(),
  budget_tokens: limits.budget_tokens.nullable().optional(),
  blocked_topics: topics.optional(),
  cache_threshold: z.number().min(0).max(1).optional(),
  // A saved answer gets old, and a day is long for anything about an order.
  cache_ttl_seconds: z.int().min(0).max(86_400).optional(),
});

export const newKey = z.object({ name: label, rpm: limits.rpm.nullish() });

export const keyChange = z.object({ rpm: limits.rpm.nullable() });

type OneTeam = { Params: { id: string } };
type OneKey = { Params: { id: string; key: string } };

type TeamsOptions = Options & {
  /** The refund agent's. It comes from the settings, so nobody could make it again on a screen. */
  agentKey?: string;
};

/** Lets an admin make teams, and set what each of them may do. */
export const teams: FastifyPluginCallback<TeamsOptions> = (app, options, done) => {
  const { db, agentKey } = options;
  readAnyBodyAsJson(app);
  app.addHook("onRequest", async (request) => {
    if (!isAdmin(request, options)) throw refusal(401, "Log in first");
  });

  app.get("/api/admin/teams", async () => {
    const all = await listTeams(db, startOfMonth(new Date()));
    return {
      teams: all.map(({ id, name, budgetMicroInr, budgetTokens, spentMicroInr }) => ({
        ...{ id, name, budget_inr: inRupees(budgetMicroInr), budget_tokens: budgetTokens },
        spent_inr: toRupees(spentMicroInr),
      })),
    };
  });

  app.post("/api/admin/teams", async (request) => {
    const { name, rpm, budget_inr, budget_tokens } = read(newTeam, request.body);
    await refuseTakenName(name);
    const key = await createTeam(db, {
      ...{ name, requestsPerMinute: rpm, budgetMicroInr: inMicros(budget_inr) },
      budgetTokens: budget_tokens,
    });
    return { id: (await findTeam(db, key))?.id, api_key: key };
  });

  app.get<OneTeam>("/api/admin/teams/:id", async (request) => {
    const team = await findNamedTeam(db, request.params.id);
    const keys = await listKeys(db, team.id);
    return {
      id: team.id,
      name: team.name,
      is_test: team.isTest,
      budget_inr: inRupees(team.budgetMicroInr),
      budget_tokens: team.budgetTokens,
      blocked_topics: team.blockedTopics,
      cache_threshold: team.cacheThreshold,
      cache_ttl_seconds: team.cacheTtlSeconds,
      keys: keys.map(({ id, name, requestsPerMinute, createdAt }) => ({
        ...{ id, name, rpm: requestsPerMinute, created_at: createdAt },
      })),
    };
  });

  // Counts from the next request on, because the gateway reads a team with each of them.
  app.patch<OneTeam>("/api/admin/teams/:id", async (request) => {
    const team = await findNamedTeam(db, request.params.id);
    const change = read(teamChange, request.body);
    if (change.name && change.name !== team.name) await refuseTakenName(change.name);
    const { budget_inr } = change;
    const wanted = {
      name: change.name,
      budgetMicroInr: budget_inr === undefined ? undefined : inMicros(budget_inr),
      budgetTokens: change.budget_tokens,
      blockedTopics: change.blocked_topics,
      cacheThreshold: change.cache_threshold,
      cacheTtlSeconds: change.cache_ttl_seconds,
    };
    if (Object.values(wanted).every((value) => value === undefined)) {
      throw refusal(400, "Say what to change");
    }
    await changeTeam(db, team.id, wanted);
    return { ok: true };
  });

  app.post<OneTeam>("/api/admin/teams/:id/keys", async (request) => {
    const { id: teamId } = await findNamedTeam(db, request.params.id);
    const { name, rpm } = read(newKey, request.body);
    return { api_key: await createKey(db, { teamId, name, requestsPerMinute: rpm }) };
  });

  app.patch<OneKey>("/api/admin/teams/:id/keys/:key", async (request) => {
    const { teamId, id } = await readKeyPlace(request.params);
    const { rpm } = read(keyChange, request.body);
    if (!(await changeKey(db, { teamId, id, requestsPerMinute: rpm }))) throw noSuchKey();
    return { ok: true };
  });

  app.delete<OneKey>("/api/admin/teams/:id/keys/:key", async (request) => {
    const place = await readKeyPlace(request.params);
    const agent = agentKey && (await findTeam(db, agentKey));
    if (agent && agent.keyId === place.id) {
      throw refusal(409, "The refund agent runs with this key, so it can't be taken back");
    }
    if (!(await deleteKey(db, place))) throw noSuchKey();
    return { ok: true };
  });

  async function readKeyPlace({ id, key }: OneKey["Params"]) {
    const { id: teamId } = await findNamedTeam(db, id);
    const { data } = z.uuid().safeParse(key);
    if (!data) throw noSuchKey();
    return { teamId, id: data };
  }

  /** Two teams with one name can't be told apart on any screen. */
  async function refuseTakenName(name: string) {
    const all = await listTeams(db, new Date());
    const taken = all.some((team) => team.name?.toLowerCase() === name.toLowerCase());
    if (taken) throw refusal(409, `There is a team called "${name}" already`);
  }
  done();
};

const noSuchKey = () => refusal(404, "This team has no key with this ID");

const inRupees = (micros: number | null) => (micros === null ? null : toRupees(micros));

function read<T>(schema: z.ZodType<T>, value: unknown) {
  const { success, data, error } = schema.safeParse(value);
  if (!success) throw refusal(400, prettifyError(error));
  return data;
}
