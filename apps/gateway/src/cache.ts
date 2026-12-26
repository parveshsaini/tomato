import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { type Database, findAnswer, findSimilarAnswers, saveAnswer, type Team } from "@tomato/db";
import { hasLabel, redactText } from "@tomato/guardrails/redact";
import { compareReply, embedReply } from "@tomato/shared/embedder";
import type { Trace } from "@tomato/shared/trace-queue";
import { z } from "zod";
import type { ChatRequest } from "./chat-request.ts";
import { type Answer, type Chunk, join } from "./provider.ts";
import type { Choice } from "./routing.ts";
import { isShortQuestion, mayMeanTheSame } from "./same-question.ts";

/** What a request must have in common with an earlier one to get the same answer. */
type Key = {
  /** A hash of all that must be the same word for word: instructions, history and settings. */
  context: string;
  question: string;
  /** Set if the caller named a model. Later callers shouldn't get what its stand-in wrote. */
  onlyFrom?: string;
};

type Asked = { route: string | undefined; line: Choice[]; chaos: Set<string> };

/** Undefined if this request must not use the cache, neither to find an answer nor to save one. */
export function readKey(
  request: ChatRequest,
  { route, line, chaos }: Asked,
  header: string | string[] = "",
): Key | undefined {
  const { model, messages, stream, stream_options, ...settings } = request;
  // The caller doesn't want it, or wants to see a provider fail.
  if (/\bskip\b/i.test(String(header)) || chaos.size > 0) return;
  // What a tool found, such as where an order is, can be different a minute later.
  const usesTools = messages.some((one) => one.role === "tool" || "tool_calls" in one);
  if (settings.tools || usesTools) return;
  // More than the usual 1 asks for a new idea each time.
  if ((settings.temperature ?? 1) > 1) return;

  const { content, ...last } = messages.at(-1) ?? {};
  const before = messages.slice(0, -1);
  // The policy as well, because a team that changes it wants another model.
  const wanted = [route ?? model, line[0]?.reason];
  const context = JSON.stringify([wanted, settings, before, last]);
  const question =
    typeof content === "string" ? content : (content ?? []).map(({ text }) => text).join("\n");
  // "Is [PHONE] registered?" is the same text for two customers, but not the same question.
  if (hasLabel(context) || hasLabel(question)) return;
  return { context: hash(context), question, ...(route === undefined && { onlyFrom: model }) };
}

const hash = (text: string) => createHash("sha256").update(text).digest("hex");

/** How surely two questions must follow from each other. Teams can't change this one. */
export const minAgreement = 0.9;

/** How many answers may wait to be saved. After that, new ones aren't. */
const maxWaiting = 100;

type Saved = { model: string; answer: Answer };

type Options = {
  db: Database;
  embedderUrl: string;
  /** Milliseconds for each step of a lookup. Whatever takes longer is a miss. */
  timeLimits?: { find: number; embed: number; compare: number };
  log?: (message: string) => void;
};

export type Cache = ReturnType<typeof openCache>;

/**
 * Serves the answer to a question that was asked before. Similarity only suggests a saved question.
 * It takes rules and a second model to accept it, because a wrong answer is worse than none.
 */
export function openCache({
  db,
  embedderUrl,
  timeLimits = { find: 50, embed: 30, compare: 100 },
  log = console.error,
}: Options) {
  /** What is just being saved, by its question and by its context, so that the next request waits. */
  const saving = new Map<string, Promise<unknown>>();
  let waiting = 0;

  async function post(path: string, body: object, patience: number) {
    const response = await fetch(embedderUrl + path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(patience),
    });
    if (!response.ok) throw new Error(`The embedder answered with a ${response.status}`);
    return response.json();
  }

  /** Looks for an answer that this team can get again. Never throws. What goes wrong is a miss. */
  async function find(team: Team, { context, question, onlyFrom = "" }: Key) {
    const place = { teamId: team.id, context, ttlSeconds: team.cacheTtlSeconds };
    const placeName = `${team.id} ${context}`;
    const questionHash = hash(question);
    const questionName = `${placeName} ${questionHash}`;
    let vector: number[] | undefined;

    async function look(): Promise<{ how: Trace["cache"]; saved?: Saved }> {
      const exact = await within(timeLimits.find, async () => {
        await saving.get(questionName);
        return findAnswer(db, place, questionHash);
      });
      if (exact) return { how: "exact", saved: exact as Saved };
      if (!isShortQuestion(question)) return { how: "miss" };

      // It may take longer than we wait for it here. If it comes before the answer does, a later
      // question can still find this one by it.
      const embedding = post("/embed", { text: question }, 2000).then((reply) => {
        vector = embedReply.parse(reply).vector;
        return vector;
      });
      const [numbers] = await within(timeLimits.embed, () =>
        Promise.all([embedding, saving.get(placeName)]),
      );
      const similar = await within(timeLimits.find, () =>
        findSimilarAnswers(db, place, numbers, team.cacheThreshold),
      );
      const best = similar.find((one) => mayMeanTheSame(one.question ?? "", question));
      if (!best) return { how: "miss" };
      const pair = { a: best.question, b: question };
      const { agreement } = compareReply.parse(await post("/compare", pair, timeLimits.compare));
      return agreement >= minAgreement ? { how: "similar", saved: best as Saved } : { how: "miss" };
    }

    const { how, saved } = await look().catch((error) => {
      log(`Couldn't look for a saved answer: ${reasonFor(error)}`);
      return { how: "miss" as const, saved: undefined };
    });

    /** Without making anyone wait. */
    function save({ model, answer }: Saved) {
      if (!mayBeKept(answer) || waiting >= maxWaiting) return;
      if (onlyFrom && model !== onlyFrom) return;
      waiting++;
      const row = { teamId: team.id, context, questionHash, model, answer };
      const written = saveAnswer(db, { ...row, ...(vector && { question, vector }) })
        .catch((error) => log(`Didn't save an answer: ${reasonFor(error)}`))
        .finally(() => waiting--);
      for (const name of [questionName, placeName]) {
        // Together with those that were there before.
        const all = Promise.all([written, saving.get(name)]).finally(() => {
          if (saving.get(name) === all) saving.delete(name);
        });
        saving.set(name, all);
      }
    }

    return {
      how,
      saved,
      save,
      /** Passes the pieces of an answer on, and saves it if they reach the end. */
      async *saveAtEnd(model: string, chunks: AsyncIterable<Chunk>) {
        const seen: Chunk[] = [];
        for await (const chunk of chunks) {
          seen.push(chunk);
          yield chunk;
        }
        save({ model, answer: await join(seen) });
      },
    };
  }

  return {
    find,
    /** Waits for the answers that are still being saved. */
    async close() {
      await Promise.all(saving.values());
    },
  };
}

/**
 * Not cut off by a limit or a filter, and no refusal, which may be a whim of the model. Nor with
 * personal data, which the model made up or knows from elsewhere, because none may be in a table.
 */
function mayBeKept({ choices: [{ message, finish_reason }] }: Answer) {
  const { content, refusal } = message;
  if (finish_reason !== "stop" || refusal || !content) return false;
  return redactText(content) === content;
}

async function within<T>(ms: number, work: () => Promise<T>): Promise<T> {
  const tooLate = sleep(ms, undefined, { ref: false }).then(() => {
    throw new Error(`It took longer than ${ms} ms`);
  });
  return Promise.race([work(), tooLate]);
}

/** Never the message of an error from Postgres, because it repeats the question. */
function reasonFor(error: unknown) {
  const { cause, message } = error as Error;
  if (cause === undefined) return error instanceof z.ZodError ? "an unknown reply" : message;
  return (cause as { code?: string }).code ?? "unknown";
}
