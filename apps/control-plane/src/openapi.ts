import { dataset } from "@tomato/shared/dataset";
import { providers } from "@tomato/shared/providers";
import { z } from "zod";
import { newTest } from "./ab-tests.ts";
import { login, wantedStats, wantedTraces } from "./admin.ts";
import { teamSettings } from "./eval-hooks.ts";
import { newRun } from "./evals.ts";
import { newPromotion, newVersion } from "./prompts.ts";
import { route } from "./routes.ts";
import { keyChange, newKey, newTeam, teamChange } from "./teams.ts";

type Json = Record<string, unknown>;

/** The rules that check a request also describe it. So the two always agree. */
const toSchema = (schema: z.ZodType) =>
  z.toJSONSchema(schema, { io: "input", target: "openapi-3.0", unrepresentable: "any" }) as Json;

const body = <T extends z.ZodType>(schema: T, example: z.input<T>) => ({
  requestBody: { content: { "application/json": { schema: toSchema(schema), example } } },
});

const query = (schema: z.ZodObject) =>
  Object.entries(toSchema(schema).properties as Json).map(([name, schema]) => ({
    ...{ name, in: "query", schema },
  }));

const inPath = (name: string, example?: string) => ({
  ...{ name, in: "path", required: true, schema: { type: "string" }, example },
});

const inHeader = (name: string, description: string, schema: Json) => ({
  ...{ name, in: "header", description, schema: { type: "string", ...schema } },
});

const answers = {
  200: "It worked",
  400: "Something in the request isn't right. The message says what",
  401: "The key is missing or wrong. For the admins: log in first, unless the dashboard is open",
  404: "There is no such thing, or it belongs to another team",
  409: "Something stands in the way, such as a name that is taken",
};

/** One address. It lists the refusals that a caller can expect there. */
function operation(tag: string, summary: string, refusals: (keyof typeof answers)[], rest = {}) {
  const responses = Object.fromEntries(
    ([200, ...refusals] as const).map((status) => [status, { description: answers[status] }]),
  );
  return { tags: [tag], summary, responses, ...rest };
}

const open = { security: [] };
const admin = { security: [{ login: [] }] };

const ask = (content: string) => ({ model: "auto", messages: [{ role: "user", content }] });

const city = { type: "object", properties: { city: { type: "string" } }, required: ["city"] };

const chatExamples = {
  question: { summary: "A question", value: ask("What is paneer made of?") },
  stream: {
    summary: "Streamed. This page shows a stream only once it has ended",
    value: {
      ...ask("Write two sentences about mangoes."),
      stream: true,
      stream_options: { include_usage: true },
    },
  },
  tool: {
    summary: "With a tool that the model may call",
    value: {
      ...ask("What is the weather in Mumbai?"),
      tools: [{ type: "function", function: { name: "get_weather", parameters: city } }],
    },
  },
  json: {
    summary: "An answer in JSON that matches a schema",
    value: {
      ...ask("Which city is the capital of Maharashtra? Answer in JSON."),
      response_format: { type: "json_schema", json_schema: { name: "place", schema: city } },
    },
  },
  prompt: {
    summary: "With a prompt of your team. Save and promote it first, under Prompts",
    value: {
      ...ask("Where is my order?"),
      prompt: { name: "support", variables: { customer_name: "Asha" } },
    },
  },
  personal: {
    summary: "With personal data. The model gets [EMAIL] and [PHONE] instead",
    value: ask("Repeat this: write to asha@example.com or call +91 98765 43210."),
  },
};

// By hand, because the rules are in the gateway, and an app doesn't import from another one.
const chatRequest = {
  type: "object",
  required: ["model", "messages"],
  properties: {
    model: {
      type: "string",
      description: "One of your routes, a model such as `gpt-6-luna`, or `auto`",
    },
    messages: { type: "array", minItems: 1, items: { type: "object" } },
    prompt: {
      type: "object",
      description: "A prompt of your team. Without a version, the one that is live",
      required: ["name"],
      properties: {
        name: { type: "string" },
        version: { type: "integer", minimum: 1 },
        variables: { type: "object" },
      },
    },
    user: { type: "string", description: "Decides which side of an A/B test this user gets" },
    stream: { type: "boolean" },
    stream_options: { type: "object", properties: { include_usage: { type: "boolean" } } },
    max_completion_tokens: { type: "integer", minimum: 1 },
    temperature: { type: "number", minimum: 0, maximum: 2 },
    top_p: { type: "number", minimum: 0, maximum: 1 },
    stop: { oneOf: [{ type: "string" }, { type: "array", items: { type: "string" } }] },
    tools: { type: "array", items: { type: "object" } },
    tool_choice: { oneOf: [{ enum: ["none", "auto", "required"] }, { type: "object" }] },
    parallel_tool_calls: { type: "boolean" },
    response_format: { type: "object" },
  },
};

const chat = operation("Chat", "Ask a model", [400, 401], {
  description:
    "The same as OpenAI's address of this name. The reply's `x-request-id` leads to its trace, and `x-tomato-cache` says whether the answer was a saved one.",
  parameters: [
    inHeader("X-Tomato-Chaos", "Treat this provider as failing, to see another one answer", {
      enum: providers.map((name) => `fail-provider=${name}`),
    }),
    inHeader("X-Tomato-Cache", "Neither use nor save an answer", { enum: ["skip"] }),
    inHeader("X-Tomato-Fallback", "Ask no other provider if the first one fails", {
      enum: ["off"],
    }),
    inHeader("X-Tomato-Session", "The same for each request of a conversation", { format: "uuid" }),
  ],
  requestBody: {
    required: true,
    content: { "application/json": { schema: chatRequest, examples: chatExamples } },
  },
});
Object.assign(chat.responses, {
  429: { description: "Over a limit or a budget. `code` says which" },
  503: { description: "No provider could answer" },
});

// By hand as well, for the same reason.
const chatMessage = {
  type: "object",
  required: ["text"],
  properties: {
    text: { type: "string", minLength: 1, maxLength: 1000 },
    broken_provider: { type: "string", nullable: true, enum: [...providers, null] },
  },
};

const chatId = inPath("id");
const traceId = inPath("id");
const support = inPath("name", "support");
const team = inPath("id");
const key = [team, inPath("key")];

// In the order in which someone would try them.
const paths = {
  "/api/eval/team": {
    post: operation("Test teams", "Make a test team and get its key", [400], {
      ...open,
      description:
        "Without a limit, leave it out. With 0, nothing is allowed. A site can switch these two addresses off.",
      ...body(teamSettings, { rpm: 60, budget_inr: 10, blocked_topics: [] }),
    }),
  },
  "/api/eval/providers": {
    get: operation("Test teams", "The providers that X-Tomato-Chaos accepts", [], open),
  },
  "/v1/chat/completions": { post: chat },
  "/api/traces/{id}": {
    get: operation("Requests", "What happened to a request", [401, 404], {
      description: "Takes the `id` of a reply, or its `x-request-id`. Never holds what was said.",
      parameters: [traceId],
    }),
  },
  "/api/traces": {
    get: operation("Requests", "All requests of one conversation", [400, 401], {
      parameters: [
        { ...{ name: "session", in: "query", required: true }, schema: { type: "string" } },
      ],
    }),
  },
  "/api/usage": {
    get: operation("Requests", "What your team used this month, and may use", [401]),
  },
  "/api/routes/{name}": {
    put: operation("Routes", "Make or change a route", [400, 401], {
      description: "Callers then use its name as the model. `default` is for all other names.",
      parameters: [support],
      ...body(route.omit({ name: true }), { policy: "fastest" }),
    }),
  },
  "/api/routes": { get: operation("Routes", "Your routes, and what each prefers", [401]) },
  "/api/ab-tests": {
    post: operation("A/B tests", "Split a route between two models", [400, 401, 404, 409], {
      ...body(newTest, {
        ...{ route: "support", model_a: "gpt-6-luna", model_b: "claude-haiku-5-5", percent_b: 50 },
      }),
    }),
    get: operation("A/B tests", "Your tests, with the numbers of both models", [401]),
  },
  "/api/ab-tests/{id}/end": {
    post: operation("A/B tests", "End a test", [401, 404], { parameters: [inPath("id")] }),
  },
  "/api/prompts/{name}/versions": {
    post: operation("Prompts", "Save a new version. It isn't live yet", [400, 401], {
      parameters: [support],
      ...body(newVersion.omit({ name: true }), {
        text: "You help customers of a food app. Greet {{customer_name}} and answer in one sentence.",
      }),
    }),
  },
  "/api/prompts/{name}/promotions": {
    post: operation("Prompts", "Make a version live, also an old one", [400, 401, 404], {
      parameters: [support],
      ...body(newPromotion.omit({ name: true }), { version: 1, by: "Asha" }),
    }),
  },
  "/api/prompts": { get: operation("Prompts", "Your prompts", [401]) },
  "/api/prompts/{name}": {
    get: operation("Prompts", "All versions of a prompt, and when each went live", [401, 404], {
      parameters: [support],
    }),
  },
  "/api/datasets/{name}/versions": {
    post: operation("Evals", "Save questions with the answers that count as right", [400, 401], {
      parameters: [support],
      ...body(dataset, {
        variables: { customer_name: "Asha" },
        cases: [
          {
            name: "capital",
            messages: [{ role: "user", content: "What is the capital of Maharashtra?" }],
            accept: [{ text: "Mumbai" }],
          },
        ],
      }),
    }),
  },
  "/api/datasets": { get: operation("Evals", "Your sets of questions", [401]) },
  "/api/datasets/{name}": {
    get: operation("Evals", "The newest version of a set", [401, 404], { parameters: [support] }),
  },
  "/api/evals": {
    post: operation("Evals", "Compare versions of a prompt and models", [400, 401, 404, 409], {
      description: "Asks each question once for every version and model. Your team pays for that.",
      ...body(newRun, { dataset: "support", prompt: "support", versions: [1], models: ["auto"] }),
    }),
    get: operation("Evals", "Your runs", [401]),
  },
  "/api/evals/{id}": {
    get: operation("Evals", "The score of each version and model", [401, 404], {
      parameters: [inPath("id")],
    }),
  },
  "/agent/api/chats": {
    post: operation("Refund agent", "Start a chat, with made-up orders", [], open),
  },
  "/agent/api/chats/{id}/messages": {
    post: operation("Refund agent", "Write to the agent", [400, 404, 409], {
      ...open,
      description:
        "It answers with a stream of events: what it says, and what each of its tools did. `broken_provider` makes one provider fail for this message.",
      parameters: [chatId],
      requestBody: {
        content: {
          "application/json": {
            schema: chatMessage,
            example: { text: "The garlic naan was missing from TOM-1042", broken_provider: null },
          },
        },
      },
    }),
  },
  "/agent/api/chats/{id}": {
    get: operation("Refund agent", "The orders, and what was refunded", [404], {
      ...open,
      parameters: [chatId],
    }),
  },
  "/agent/api/chats/{id}/calls": {
    get: operation("Refund agent", "Its requests to the gateway, with time and cost", [404], {
      ...open,
      parameters: [chatId],
    }),
  },
  "/api/admin/login": {
    post: operation("Admin", "Log in. Not needed where the dashboard is open", [401, 404], {
      ...open,
      description: "The browser keeps the login for 12 hours. Then the addresses below work here.",
      ...body(login, { password: "the setting ADMIN_PASSWORD" }),
    }),
  },
  "/api/admin/stats": {
    get: operation("Admin", "The numbers of the dashboard", [400, 401], {
      ...admin,
      parameters: query(wantedStats),
    }),
  },
  "/api/admin/traces": {
    get: operation("Admin", "The newest requests of all teams, 50 at a time", [400, 401], {
      ...admin,
      parameters: query(wantedTraces),
    }),
  },
  "/api/admin/traces/{id}": {
    get: operation("Admin", "What happened to a request of any team", [401, 404], {
      ...admin,
      parameters: [traceId],
    }),
  },
  "/api/admin/teams": {
    get: operation("Admin", "All teams, and what they spent this month", [401], admin),
    post: operation("Admin", "Make a team, and get its first key", [400, 401, 409], {
      ...admin,
      ...body(newTeam, { name: "Search", rpm: 100, budget_inr: 5000, budget_tokens: null }),
    }),
  },
  "/api/admin/teams/{id}": {
    get: operation("Admin", "One team, with its keys", [401, 404], {
      ...admin,
      parameters: [team],
    }),
    patch: operation("Admin", "Change what a team may do", [400, 401, 404, 409], {
      ...admin,
      parameters: [team],
      ...body(teamChange, { budget_inr: 8000, blocked_topics: ["legal advice"] }),
    }),
  },
  "/api/admin/teams/{id}/keys": {
    post: operation("Admin", "Make another key", [400, 401, 404], {
      ...admin,
      parameters: [team],
      ...body(newKey, { name: "staging", rpm: 20 }),
    }),
  },
  "/api/admin/teams/{id}/keys/{key}": {
    patch: operation("Admin", "Change how many requests a minute a key may send", [400, 401, 404], {
      ...admin,
      parameters: key,
      ...body(keyChange, { rpm: 50 }),
    }),
    delete: operation("Admin", "Take a key back. It stops working at once", [401, 404], {
      ...admin,
      parameters: key,
    }),
  },
  "/api/admin/assistant": {
    get: operation("Admin", "The token for an AI assistant, if it needs one", [401], {
      ...admin,
      description: "The assistant sends it to `/mcp`, which speaks MCP and so isn't on this page.",
    }),
  },
  "/api/admin/logout": { post: operation("Admin", "Log out", [], open) },
};

export const openapi = {
  openapi: "3.0.3",
  info: {
    title: "Tomato",
    version: "1",
    description: [
      "One API for OpenAI, Gemini and Claude. Also here: the [start page](/), the [dashboard](/#/dashboard) and the [refund agent](/agent/).",
      "1. Make a test team, and copy its `api_key`.",
      "2. Press **Authorize** and paste the key.",
      "3. Ask a model, or try anything else. The examples work from top to bottom.",
    ].join("\n"),
  },
  security: [{ key: [] }],
  components: {
    securitySchemes: {
      key: { type: "http", scheme: "bearer", description: "Your team's API key" },
      login: {
        ...{ type: "apiKey", in: "cookie", name: "tomato_admin" },
        description: "Nothing to fill in here. Use `POST /api/admin/login`.",
      },
    },
  },
  paths,
};
