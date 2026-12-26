import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { createTeam, findTeam, type Team } from "@tomato/db";
import { createTestDatabase } from "@tomato/db/testing";
import { afterAll, beforeAll, expect, test } from "vitest";
import { loadModels } from "../../apps/embedder/src/models.ts";
import { createEmbedder } from "../../apps/embedder/src/server.ts";
import { type Cache, openCache } from "../../apps/gateway/src/cache.ts";
import type { Answer } from "../../apps/gateway/src/provider.ts";

type Pair = { same: boolean; a: string; b: string };

const answer: Answer = {
  choices: [
    {
      index: 0,
      message: { role: "assistant", content: "An answer", refusal: null },
      finish_reason: "stop",
    },
  ],
  usage: undefined,
};

// The real models, Postgres and rules, with the settings of a new team.
let database: Awaited<ReturnType<typeof createTestDatabase>>;
let embedder: ReturnType<typeof createEmbedder>;
let cache: Cache;
let team: Team;
const log: string[] = [];

// The first time, it downloads the models.
beforeAll(async () => {
  const [created, models] = await Promise.all([createTestDatabase(), loadModels()]);
  database = created;
  embedder = createEmbedder(models);
  await embedder.listen({ port: 0, host: "127.0.0.1" });
  const { port } = embedder.server.address() as AddressInfo;
  const { db } = database;
  cache = openCache({
    ...{ db, embedderUrl: `http://127.0.0.1:${port}`, log: (line: string) => void log.push(line) },
    timeLimits: { find: 60_000, embed: 60_000, compare: 60_000 },
  });
  team = (await findTeam(db, await createTeam(db, {}))) as Team;
}, 120_000);

afterAll(async () => {
  await cache.close();
  await embedder.close();
  await database.drop();
});

test.each([
  // We chose the rules with these before our eyes.
  { file: "pairs.json", atLeast: 0.3 },
  // These came afterwards, to see how the rules do with questions they weren't made for. With a
  // threshold of 0.7, one of the 70 got a wrong answer, a pun: "open the present", "open at present".
  { file: "unseen-pairs.json", atLeast: 0.5 },
])(
  "no question gets the answer to another one: $file",
  { timeout: 120_000 },
  async ({ file, atLeast }) => {
    const pairs: Pair[] = JSON.parse(await readFile(`${import.meta.dirname}/${file}`, "utf8"));
    const hits: Pair[] = [];
    const waiting = [...pairs];
    async function work() {
      for (let pair = waiting.shift(); pair; pair = waiting.shift()) {
        const context = randomUUID();
        (await cache.find(team, { context, question: pair.a })).save({ model: "m", answer });
        if ((await cache.find(team, { context, question: pair.b })).saved) hits.push(pair);
      }
    }
    // A few at a time, so that none has to wait long for the embedder.
    await Promise.all(Array.from({ length: 8 }, work));

    // A lookup that broke off is a miss too, and would look like caution.
    expect(log).toEqual([]);
    expect(hits.filter(({ same }) => !same)).toEqual([]);
    const right = pairs.filter(({ same }) => same).length;
    expect(hits.filter(({ same }) => same).length / right).toBeGreaterThanOrEqual(atLeast);
  },
);
