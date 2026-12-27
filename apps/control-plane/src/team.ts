import { type Database, findTeam, findTeamById } from "@tomato/db";
import { readBearer } from "@tomato/shared/bearer";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { isAdmin } from "./login.ts";

export type Options = {
  db: Database;
  /** Of the admins. Without one, nobody can log in. */
  password?: string;
  /** Makes everyone an admin, without logging in. For a demo. */
  open?: boolean;
};

/**
 * The team whose API key came with the request. Or the one that an admin named in `X-Tomato-Team`, so
 * that the admin screens can use the same addresses as the teams.
 */
export async function requireTeam({ db, ...access }: Options, request: FastifyRequest) {
  const named = request.headers["x-tomato-team"];
  if (named !== undefined && isAdmin(request, access)) return findNamedTeam(db, named);
  const key = readBearer(request.headers.authorization);
  const team = key && (await findTeam(db, key));
  if (!team) throw refusal(401, "Send your team's API key as `Authorization: Bearer <key>`");
  return team;
}

export async function findNamedTeam(db: Database, named: unknown) {
  const { data: id } = z.uuid().safeParse(named);
  const team = id && (await findTeamById(db, id));
  if (!team) throw refusal(404, "There is no team with this ID");
  return team;
}

export function refusal(statusCode: number, message: string) {
  return Object.assign(new Error(message), { statusCode });
}
