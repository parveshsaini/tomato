import { Readable } from "node:stream";
import type { Database, Team } from "@tomato/db";
import { redactAll } from "@tomato/guardrails/redact";
import { readBearer } from "@tomato/shared/bearer";
import { readAnyBodyAsJson } from "@tomato/shared/json-body";
import type { Attempt, TraceQueue } from "@tomato/shared/trace-queue";
import type { FastifyPluginCallback, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { type Bill, openBill } from "./bill.ts";
import type { Breakers } from "./breaker.ts";
import { type Cache, readKey } from "./cache.ts";
import { type ChatRequest, chatRequest, type ParsedRequest } from "./chat-request.ts";
import { mostItCanUse } from "./cost.ts";
import { ApiError, toApiError } from "./errors.ts";
import { askInLine, type TimeLimits } from "./fallback.ts";
import { askForJson, readJsonCheck } from "./json.ts";
import { openKnownTeams } from "./known-teams.ts";
import type { Limits } from "./limits.ts";
import { addPrompt } from "./prompt.ts";
import { type Chunk, join, saysSomething, split } from "./provider.ts";
import type { RankedProvider } from "./providers.ts";
import { type Choice, chooseProviders, createSpeeds, readChaos } from "./routing.ts";
import { askAboutTopics, readTopic } from "./topics.ts";
import {
  type Notes,
  readSession,
  reasonFor,
  startTrace,
  traceModelName,
  traceUsage,
} from "./trace.ts";

declare module "fastify" {
  interface FastifyRequest {
    team: Team;
  }
}

export type ChatOptions = {
  db: Database;
  providers: RankedProvider[];
  traces: TraceQueue;
  breakers: Pick<Breakers, "choose" | "report">;
  limits: Pick<Limits, "admit">;
  cache: Pick<Cache, "find">;
  /** Rupees for a dollar. */
  usdToInr: number;
  timeLimits?: TimeLimits;
};

const noRoutes = { routes: new Map(), abTests: new Map() };

// Room for about two million tokens of English.
const bodyLimit = 10 * 1024 * 1024;

/** `POST /v1/chat/completions`, the path of every request, from top to bottom. */
export const chat: FastifyPluginCallback<ChatOptions> = (app, options, done) => {
  const { db, providers, traces, breakers, limits, cache, usdToInr } = options;
  const { timeLimits = { attempt: 10_000, total: 60_000 } } = options;
  const speeds = createSpeeds();
  const findTeam = openKnownTeams({ db });
  readAnyBodyAsJson(app);
  // Before the key is checked, so that refused requests leave a trace too.
  app.addHook("onRequest", async (request, reply) => startTrace(request, reply, traces));

  app.post(
    "/v1/chat/completions",
    // Before the body is read, so that a stranger can't make us read ten megabytes.
    { bodyLimit, onRequest: (request) => authenticate(findTeam, request) },
    async (request, reply) => {
      const { trace, team } = request;
      trace.session = readSession(request.headers["x-tomato-session"]);
      // The name can be an email address. It chooses the side in an A/B test, and goes nowhere else.
      const { user, ...asked } = parse(request.body);
      // From here on, nobody sees what the caller really sent. If this fails, the request ends.
      const body = redact(await addPrompt(asked, { db, team, trace }));
      traceModelName(trace, body.model);
      trace.stream = body.stream ?? false;
      const jsonCheck = readJsonCheck(body);
      const { route, line, turn } = chooseProviders(
        ...([body.model, team, providers, speeds] as const),
        user || trace.session || request.id,
      );
      // Whoever compares models wants no stand-in.
      if (/\boff\b/i.test(String(request.headers["x-tomato-fallback"]))) line.splice(1);
      trace.route = route;
      const chaos = readChaos(request.headers["x-tomato-chaos"]);
      const cacheHeader = request.headers["x-tomato-cache"];
      const caller = untilCallerLeaves(reply);

      const main = { request: body, line };
      const topics = team.blockedTopics;
      const topicCheck = topics.length > 0 && {
        request: askAboutTopics(body, topics),
        // Always the cheapest first. What the team prefers is for its answers.
        line: chooseProviders("", noRoutes, providers, speeds).line,
      };

      const hold = holdFor(topicCheck ? [topicCheck, main] : [main], chaos, usdToInr);
      const settle = await limits.admit(request.id, team, hold);
      const bill = openBill({ usdToInr, trace, settle });
      // However the request ends. First in line, because the trace is sent off at the same moment.
      reply.raw.prependOnceListener("close", bill.close);

      const ask = <T>(
        call: Call,
        finish: (chunks: AsyncIterable<Chunk>) => T | Promise<T>,
        special: { purpose?: Attempt["purpose"]; trace?: Notes } = {},
      ) =>
        askInLine(call.line, call.request, finish, {
          ...{ chaos, speeds, breakers, teamId: team.id, caller, timeLimits, trace },
          ...{ measure: bill.measure, log: request.log, ...special },
        });
      const askInJson = (check: NonNullable<typeof jsonCheck>) =>
        askForJson(body, check, trace, (request, purpose) =>
          ask({ request, line }, join, { purpose }),
        );

      try {
        if (topicCheck) {
          trace.attempts = [];
          const { answer: topic } = await ask(topicCheck, (chunks) => readTopic(chunks, topics), {
            purpose: "topic check",
            // Of the trace, it gets only the attempts. Who judges a request isn't who answers it.
            trace: { attempts: trace.attempts },
          });
          if (topic !== undefined) {
            throw new ApiError(400, `Your team has blocked the topic "${topic}"`, {
              code: "content_policy_violation",
            });
          }
        }

        // Only now, because a request that was stopped before says nothing about a model.
        if (turn) Object.assign(trace, { abTest: turn.id, abOption: turn.option });

        // After the topic check, so that a team's list also holds for what was answered before it.
        // Not in an A/B test. A saved answer could be from the other model.
        const mayUseCache = team.cacheTtlSeconds > 0 && !turn;
        const key = mayUseCache && readKey(body, { route, line, chaos }, cacheHeader);
        const lookup = key ? await cache.find(team, key) : undefined;
        const saved = lookup?.saved;
        trace.cache = lookup?.how ?? "skip";
        reply.header("x-tomato-cache", saved ? "hit" : trace.cache);
        if (saved) trace.model = saved.model;

        const heading = {
          id: `chatcmpl-${request.id}`,
          created: Math.floor(Date.now() / 1000),
        };
        // The model is the one that answered, not the one that was asked for.
        if (!body.stream) {
          const { model, answer } =
            saved ?? (await (jsonCheck ? askInJson(jsonCheck) : ask(main, join)));
          if (!saved) lookup?.save({ model, answer });
          const { choices, usage } = answer;
          if (usage) traceUsage(trace, usage);
          await bill.close();
          return { ...heading, object: "chat.completion", model, choices, usage };
        }

        // The answer has begun, but nothing is sent yet. So a failure could still have its own
        // status. JSON is even complete, because half of it can't be checked.
        const whole = saved ?? (jsonCheck && (await askInJson(jsonCheck)));
        const { model, answer } = whole
          ? { ...whole, answer: split(whole.answer) }
          : await ask(main, (chunks) => chunks);
        const chunks = saved || !lookup ? answer : lookup.saveAtEnd(model, answer);
        const withUsage = body.stream_options?.include_usage === true;
        const events = toEvents({ ...heading, model }, chunks, withUsage, bill, request, reply);
        return reply
          .type("text/event-stream")
          .header("cache-control", "no-cache")
          .send(Readable.from(events));
      } catch (error) {
        // Before the caller hears of it, so that their next request finds the right budget.
        await bill.close();
        throw error;
      }
    },
  );
  done();
};

async function authenticate(findTeam: ReturnType<typeof openKnownTeams>, request: FastifyRequest) {
  const key = readBearer(request.headers.authorization);
  const team =
    key &&
    (await findTeam(key).catch((cause) => {
      // Not a 401. The key may be fine, and callers would throw it away.
      throw new ApiError(503, "We can't check API keys right now. Please try again.", { cause });
    }));
  if (!team) {
    throw new ApiError(401, "Send a valid API key as `Authorization: Bearer <key>`", {
      code: "invalid_api_key",
    });
  }
  request.trace.teamId = team.id;
  request.team = team;
}

/** The longest answer that our models can write. */
const longestAnswer = 128_000;

/**
 * Hardly any answer is longer. The cap for test teams counts on this: with the longest answer, less
 * than a hundred requests without a limit would seem to use up a whole day, and cost almost nothing.
 */
const longAnswer = 16_000;

type Call = { request: ChatRequest; line: Choice[] };

/** What to set aside for all calls together, at the prices of who will probably answer them. */
function holdFor(calls: Call[], chaos: Set<string>, usdToInr: number) {
  const most = (longest: number) => {
    const total = { microInr: 0, tokens: 0 };
    for (const { request, line } of calls) {
      const works = line.find(({ provider }) => !chaos.has(provider.name));
      const { provider } = works ?? (line[0] as Choice);
      const { microInr, tokens } = mostItCanUse(request, provider, usdToInr, longest);
      total.microInr += microInr;
      total.tokens += tokens;
    }
    return total;
  };
  return { own: most(longestAnswer), shared: most(longAnswer) };
}

/** Fastify's own `request.signal` can't do this. It aborts as soon as the body has been read. */
function untilCallerLeaves(reply: FastifyReply) {
  const caller = new AbortController();
  reply.raw.once("close", () => caller.abort());
  return caller.signal;
}

function parse(body: unknown): ParsedRequest {
  const { success, data, error } = chatRequest.safeParse(body);
  if (success) return data;

  const [issue] = error.issues;
  const param = z.core.toDotPath(issue?.path ?? []) || null;
  const message = issue?.message ?? "The request is not valid";
  throw new ApiError(400, param ? `${param}: ${message}` : message, { param });
}

/** Without the token limit. One of ten digits is no phone number. */
function redact({ max_completion_tokens, ...request }: ChatRequest): ChatRequest {
  return { ...redactAll(request), max_completion_tokens };
}

/**
 * Writes the pieces as server-sent events, and ends with an error event if the answer breaks off.
 * The bill is closed before the end, so that the caller's next request finds the right budget.
 */
async function* toEvents(
  heading: object,
  chunks: AsyncIterable<Chunk>,
  withUsage: boolean,
  bill: Bill,
  request: FastifyRequest,
  reply: FastifyReply,
) {
  const { trace, log } = request;
  const event = (data: object) => `data: ${JSON.stringify(data)}\n\n`;
  try {
    for await (const chunk of chunks) {
      if (chunk.usage) traceUsage(trace, chunk.usage);
      // Many clients read choices[0] without checking that it exists.
      if (chunk.usage && !withUsage) continue;
      if (saysSomething(chunk)) trace.firstTokenMs ??= Math.ceil(reply.elapsedTime);
      yield event({ ...heading, object: "chat.completion.chunk", ...chunk });
    }
    await bill.close();
    yield "data: [DONE]\n\n";
  } catch (error) {
    // The status was sent long ago, so this event is the only way left to say it.
    const shown = toApiError(error);
    if (shown.status >= 500) log.error(error);
    trace.status = shown.status;
    trace.error = reasonFor(error);
    const lastAttempt = trace.attempts?.at(-1);
    if (lastAttempt) lastAttempt.error = trace.error;
    await bill.close();
    yield event(shown.body);
  }
}
