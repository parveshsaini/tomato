import { setTimeout as sleep } from "node:timers/promises";
import { createClient } from "@redis/client";
import { z } from "zod";

/** One call to a provider, or one we skipped because of the chaos header or an open breaker. */
export const attempt = z.object({
  provider: z.string(),
  model: z.string(),
  /** Why this one: a policy, `named`, `A/B test`, `retry`, `fallback`, `half-open` or `last resort`. */
  reason: z.string(),
  /** Missing if the call was for the answer itself. A repair corrects an answer in JSON. */
  purpose: z.enum(["topic check", "repair"]).optional(),
  /** Missing if it answered. */
  error: z.string().optional(),
  /** Until it failed, or began to answer. */
  durationMs: z.int(),
  /** Zero if it cost nothing. */
  costMicroInr: z.int().optional(),
  /** Set if the provider never told us the final token counts. */
  estimated: z.boolean().optional(),
});

export type Attempt = z.output<typeof attempt>;

/** `exact` and `similar` are hits: the same question, word for word or in other words. */
const cache = z.enum(["exact", "similar", "miss", "skip"]);

/** What we keep about a request: names and numbers, and never what was said. */
export const trace = z.object({
  /** The request's own ID. */
  id: z.uuid(),
  /** Missing if the key was wrong. */
  teamId: z.uuid().optional(),
  startedAt: z.coerce.date(),
  /** What the caller's requests of one conversation have in common. */
  session: z.uuid().optional(),
  requestedModel: z.string().optional(),
  /** Whose policy chose the provider. Missing if the caller named a model. */
  route: z.string().optional(),
  /** The prompt from the registry that was used, and in which version. */
  prompt: z.string().optional(),
  promptVersion: z.int().optional(),
  /** Set if the route was split between two models: which test, and whose turn it was. */
  abTest: z.uuid().optional(),
  abOption: z.enum(["a", "b"]).optional(),
  /** In the order they were made. */
  attempts: z.array(attempt).optional(),
  /** Who answered, or was the last to fail. Missing if the request never got that far. */
  provider: z.string().optional(),
  model: z.string().optional(),
  stream: z.boolean().optional(),
  /** The HTTP status. A stream that broke off counts as failed, and 499 means the caller left. */
  status: z.int(),
  error: z.string().optional(),
  durationMs: z.int(),
  /** Until the first text or tool call. Only for streams. */
  firstTokenMs: z.int().optional(),
  promptTokens: z.int().optional(),
  completionTokens: z.int().optional(),
  /** Of all attempts together. Missing if a limit or a mistake kept the request from any provider. */
  costMicroInr: z.int().optional(),
  /** Whether a saved answer was served. Missing if the request ended before we looked for one. */
  cache: cache.optional(),
});

export type Trace = z.output<typeof trace>;

export type QueueAddress = {
  url: string;
  /** Another name for each test, so that they don't read each other's traces. */
  name?: string;
};

/** Where the queue is, if nobody says otherwise. A Redis stream, so nothing is lost on the way. */
export const defaultName = "traces";

/** How many traces wait in our memory while Redis is away. */
const maxInMemory = 1000;

/** How many wait in Redis while the worker is away. 40 to 70 MB. */
const maxInRedis = 100_000;

// Redis can also drop the oldest by itself, but then nobody would know.
const addUnlessFull = `
  if redis.call("XLEN", KEYS[1]) >= ${maxInRedis} then
    return redis.error_reply("The queue is full")
  end
  return redis.call("XADD", KEYS[1], "*", "trace", ARGV[1])`;

/** The gateway's end of the queue. Never throws and never makes anyone wait. */
export function openTraceQueue({ url, name = defaultName }: QueueAddress) {
  // By itself, the client gives up on a command after 5 seconds. Our traces wait until Redis is back.
  const redis = createClient({ url, commandOptions: { timeout: undefined } });
  // Without this, losing Redis would crash us. The client keeps trying by itself.
  redis.on("error", (error) => console.error("Can't reach Redis:", error.message));
  // Only fails if we close before Redis was ever there.
  redis.connect().catch(() => {});

  let waiting = 0;
  let dropped = 0;

  /** Until Redis has the trace. While Redis is away, the client holds on to it. */
  async function send(trace: Trace) {
    // The client has a limit of its own, but its greeting to Redis counts too. So once it is full,
    // it stumbles when Redis returns, and reports traces as lost that weren't.
    if (waiting >= maxInMemory) throw new Error("Too many are waiting for Redis");
    waiting++;
    try {
      await redis.eval(addUnlessFull, { keys: [name], arguments: [JSON.stringify(trace)] });
    } finally {
      waiting--;
    }
  }

  return {
    add(trace: Trace) {
      send(trace).catch((error) => {
        dropped++;
        console.error(`Dropped a trace, ${dropped} so far:`, error.message);
      });
    },
    /** How many traces were lost since we started. */
    get dropped() {
      return dropped;
    },
    /** Sends what still waits, but doesn't let a missing Redis hold up a restart. */
    async close() {
      await Promise.race([redis.close(), sleep(1000, null, { ref: false })]);
      redis.destroy();
    },
  };
}

export type TraceQueue = Pick<ReturnType<typeof openTraceQueue>, "add">;
