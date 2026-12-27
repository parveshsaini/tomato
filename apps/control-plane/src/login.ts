import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { FastifyRequest } from "fastify";
import type { Options } from "./team.ts";

export const cookie = "tomato_admin";

/** How long a login lasts. */
export const hours = 12;

const hash = (text: string) => createHash("sha256").update(text).digest();

/** Compares without telling by its speed how much was right. */
export const same = (a: string, b: string) => timingSafeEqual(hash(a), hash(b));

/** Signed with the password itself. So a new password ends every login, and there is one secret. */
export const sign = (password: string, until: number) =>
  createHmac("sha256", hash(password)).update(`admin until ${until}`).digest("base64url");

/**
 * What an AI assistant sends instead of the password. It opens only what can be read. It follows from
 * the password, so a new one ends it too, and there is no other secret to keep.
 */
export const readToken = (password: string) =>
  `tomato_read_${createHmac("sha256", hash(password)).update("read only").digest("base64url")}`;

/** Whether the request comes from someone who logged in, or from anyone if this is open to all. */
export function isAdmin(request: FastifyRequest, { password, open }: Omit<Options, "db">) {
  if (open) return true;
  if (!password) return false;
  const [, until = "", signature = ""] =
    new RegExp(`(?:^|;\\s*)${cookie}=(\\d+)\\.([\\w-]+)`).exec(request.headers.cookie ?? "") ?? [];
  return Number(until) > Date.now() && same(signature, sign(password, Number(until)));
}
