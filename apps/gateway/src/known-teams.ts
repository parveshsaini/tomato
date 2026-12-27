import { setTimeout as sleep } from "node:timers/promises";
import { type Database, findTeam, hashKey, type Team } from "@tomato/db";

type Options = {
  db: Database;
  /** Milliseconds that a team we know waits for Postgres. */
  patience?: number;
  /** Milliseconds that a team is remembered after its last request. */
  keepFor?: number;
  /** How many teams are remembered at once. */
  most?: number;
};

/**
 * Finds the team that a key belongs to. Postgres is asked every time, so a key that was taken back
 * or a new budget counts at once. What it said last is only used while it doesn't answer.
 */
export function openKnownTeams({
  db,
  patience = 1_000,
  keepFor = 60 * 60_000,
  most = 10_000,
}: Options) {
  /** By the hash of the key, the longest unused first. */
  const known = new Map<string, { team: Team; until: number }>();

  function remember(hash: string, team: Team | undefined) {
    known.delete(hash);
    if (team) known.set(hash, { team, until: Date.now() + keepFor });
    const [oldest] = known.keys();
    if (known.size > most && oldest) known.delete(oldest);
    return team;
  }

  return async (key: string) => {
    const hash = hashKey(key);
    const asked = findTeam(db, key).then((team) => remember(hash, team));
    const last = known.get(hash);
    if (!last || last.until < Date.now()) return asked;
    const tooSlow = sleep(patience, undefined, { ref: false }).then(() => {
      throw new Error(`no answer in ${patience} ms`);
    });
    return Promise.race([asked, tooSlow]).catch((error) => {
      // The message itself holds the whole query.
      const { message } = error.cause ?? error;
      console.error("Used what we remember of a team, because Postgres failed:", message);
      return last.team;
    });
  };
}
