import { randomUUID } from "node:crypto";
import {
  createKey,
  createTeam,
  findTeam,
  saveDatasetVersion,
  savePromptVersion,
  saveSpend,
  startEvalRun,
} from "@tomato/db";
import { createTestDatabase } from "@tomato/db/testing";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createControlPlane } from "./server.ts";

const adminPassword = randomUUID();
const agentKey = randomUUID();
let database: Awaited<ReturnType<typeof createTestDatabase>>;
let app: ReturnType<typeof createControlPlane>;
let cookies: Record<string, string>;

beforeAll(async () => {
  database = await createTestDatabase();
  const { db } = database;
  app = createControlPlane({ db, evalHooksEnabled: false, adminPassword, agentKey });
  const login = { method: "POST", url: "/api/admin/login" } as const;
  const response = await app.inject({ ...login, payload: { password: adminPassword } });
  cookies = Object.fromEntries(response.cookies.map(({ name, value }) => [name, value]));
});
afterAll(async () => {
  await app.close();
  await database.drop();
});

type Method = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";

/** Asks as an admin. */
const ask = (method: Method, url: string, payload?: object, headers = {}) =>
  app.inject({ method, url, cookies, headers, ...(payload && { payload }) });

const aName = () => `team ${randomUUID().slice(0, 8)}`;

async function aTeam(settings: object = {}) {
  const made = await ask("POST", "/api/admin/teams", { name: aName(), ...settings });
  expect(made.statusCode).toBe(200);
  const { id, api_key: key } = made.json();
  const place = `/api/admin/teams/${id}`;
  return { id, key, place, read: async () => (await ask("GET", place)).json() };
}

test("a new team can start at once, with the limits it was given", async () => {
  const { id, key, read } = await aTeam({ rpm: 0, budget_inr: 0.5, budget_tokens: 0 });

  expect(await findTeam(database.db, key)).toMatchObject({
    ...{ id, requestsPerMinute: 0, budgetMicroInr: 500_000, budgetTokens: 0, isTest: false },
  });
  expect(await read()).toMatchObject({ budget_inr: 0.5, budget_tokens: 0, keys: [{ rpm: 0 }] });
});

test("no limit is not the same as a limit of zero", async () => {
  const { key } = await aTeam({ rpm: null });
  expect(await findTeam(database.db, key)).toMatchObject({
    ...{ requestsPerMinute: null, budgetMicroInr: null, budgetTokens: null },
  });
});

test("a key is shown once, and never again", async () => {
  const { key, place, read } = await aTeam();
  const second = (await ask("POST", `${place}/keys`, { name: "search", rpm: 5 })).json().api_key;
  const { id: teamId } = (await findTeam(database.db, second)) ?? {};
  const later = JSON.stringify([await read(), (await ask("GET", "/api/admin/teams")).json()]);

  expect(teamId).toBeDefined();
  for (const one of [key, second]) expect(later).not.toContain(one);
  expect(later).not.toMatch(/hash/i);
  expect((await read()).keys).toMatchObject([
    { name: null, rpm: null },
    { name: "search", rpm: 5 },
  ]);
});

test("two teams can't have one name", async () => {
  const name = `Search ${randomUUID().slice(0, 8)}`;
  const { place } = await aTeam({ name });
  const other = await aTeam();
  const taken = name.toUpperCase();

  expect((await ask("POST", "/api/admin/teams", { name: taken })).statusCode).toBe(409);
  expect((await ask("PATCH", other.place, { name: taken })).statusCode).toBe(409);
  // Its own name is not taken.
  expect((await ask("PATCH", place, { name, budget_inr: 1 })).statusCode).toBe(200);
});

test("changes only what is given, and counts at once", async () => {
  const { key, place, read } = await aTeam({ budget_inr: 5, budget_tokens: 100 });
  const change = { blocked_topics: [" politics "], cache_threshold: 0.9, cache_ttl_seconds: 0 };
  await ask("PATCH", place, change);
  expect(await findTeam(database.db, key)).toMatchObject({
    ...{ budgetMicroInr: 5_000_000, budgetTokens: 100, blockedTopics: ["politics"] },
    ...{ cacheThreshold: 0.9, cacheTtlSeconds: 0 },
  });

  await ask("PATCH", place, { budget_inr: null, budget_tokens: null });
  expect(await read()).toMatchObject({
    ...{ budget_inr: null, budget_tokens: null, blocked_topics: ["politics"] },
  });
  await ask("PATCH", place, { budget_inr: 0 });
  expect(await read()).toMatchObject({ budget_inr: 0 });
});

test.each<[string, object]>([
  ["nothing", {}],
  ["a budget below zero", { budget_inr: -1 }],
  ["half a token", { budget_tokens: 0.5 }],
  ["no name", { name: " " }],
  ["a name with a phone number", { name: "98765 43210" }],
  ["a threshold over 1", { cache_threshold: 80 }],
  ["a time over a day", { cache_ttl_seconds: 86_401 }],
])("refuses to change a team to %s", async (_name, change) => {
  const { place, read } = await aTeam();
  const before = await read();
  expect((await ask("PATCH", place, change)).statusCode).toBe(400);
  expect(await read()).toEqual(before);
});

test("a key that is taken back stops working, and the others go on", async () => {
  const { key, place, read } = await aTeam();
  const second = (await ask("POST", `${place}/keys`, { name: "search" })).json().api_key;
  const [first] = (await read()).keys;
  await ask("PATCH", `${place}/keys/${first.id}`, { rpm: 7 });
  expect(await findTeam(database.db, key)).toMatchObject({ requestsPerMinute: 7 });
  expect((await ask("DELETE", `${place}/keys/${first.id}`)).statusCode).toBe(200);

  expect(await findTeam(database.db, key)).toBeUndefined();
  expect(await findTeam(database.db, second)).toMatchObject({ requestsPerMinute: null });
  expect((await ask("DELETE", `${place}/keys/${first.id}`)).statusCode).toBe(404);
});

test("nobody can take away the key that the refund agent runs with", async () => {
  await createTeam(database.db, { name: "refund-agent" }, agentKey);
  const { id, keyId } = (await findTeam(database.db, agentKey)) ?? {};
  const place = `/api/admin/teams/${id}/keys`;
  const { api_key: second } = (await ask("POST", place, { name: "another" })).json();
  const { keyId: secondId } = (await findTeam(database.db, second)) ?? {};

  expect((await ask("DELETE", `${place}/${keyId}`)).statusCode).toBe(409);
  expect(await findTeam(database.db, agentKey)).toBeDefined();
  expect((await ask("DELETE", `${place}/${secondId}`)).statusCode).toBe(200);
});

test("a key can't be changed through another team", async () => {
  const [one, other] = [await aTeam(), await aTeam()];
  const [{ id }] = (await one.read()).keys;
  for (const key of [id, "nonsense"]) {
    const url = `${other.place}/keys/${key}`;
    expect((await ask("PATCH", url, { rpm: 1 })).statusCode).toBe(404);
    expect((await ask("DELETE", url)).statusCode).toBe(404);
  }
  expect(await findTeam(database.db, one.key)).toMatchObject({ requestsPerMinute: null });
});

test("the key of a running eval isn't listed, and nobody can take it back", async () => {
  const { db } = database;
  const { id: teamId, place, read } = await aTeam();
  await savePromptVersion(db, { teamId, name: "p", text: "Hi" });
  const content = { request: {}, variables: {}, cases: [] };
  await saveDatasetVersion(db, { teamId, name: "d", content });
  const run = { prompt: "p", promptVersions: [1], models: ["m"], dataset: "d", datasetVersion: 1 };
  const { id: evalRunId } = await startEvalRun(db, { teamId, ...run });
  const key = await createKey(db, { teamId, evalRunId });
  const { keyId } = (await findTeam(db, key)) ?? {};

  expect((await read()).keys).toHaveLength(1);
  expect((await ask("DELETE", `${place}/keys/${keyId}`)).statusCode).toBe(404);
});

test("lists teams with what they spent this month, without those of outside tests", async () => {
  const { id: teamId } = await aTeam({ name: "spender", budget_inr: 9 });
  await createTeam(database.db, { name: "from a test", isTest: true });
  const day = 24 * 60 * 60 * 1000;
  const spend = [new Date(), new Date(Date.now() - 32 * day)].map((startedAt) => ({
    ...{ requestId: randomUUID(), attempt: 1, teamId, startedAt, provider: "openai", model: "m" },
    ...{ inputTokens: 1, cachedTokens: 0, cacheWriteTokens: 0, outputTokens: 1, usdToInr: 90 },
    ...{ estimated: false, costMicroInr: 2_000_000 },
  }));
  await saveSpend(database.db, spend);
  const { teams } = (await ask("GET", "/api/admin/teams")).json();

  expect(teams).toContainEqual({
    ...{ id: teamId, name: "spender", budget_inr: 9, budget_tokens: null, spent_inr: 2 },
  });
  expect(JSON.stringify(teams)).not.toContain("from a test");
});

test("an admin can act for a team, with the addresses that the team uses", async () => {
  const { id, key } = await aTeam();
  const named = { "x-tomato-team": id };
  await ask("PUT", "/api/routes/support", { policy: "fastest" }, named);
  await ask("POST", "/api/prompts/hello/versions", { text: "Hi" }, named);
  const promoted = { version: 1, by: "Asha" };
  await ask("POST", "/api/prompts/hello/promotions", promoted, named);

  const asTeam = (url: string) =>
    app.inject({ url, headers: { authorization: `Bearer ${key}` } }).then((one) => one.json());
  expect(await asTeam("/api/routes")).toMatchObject({
    routes: [{ name: "default" }, { name: "support", policy: "fastest" }],
  });
  expect(await asTeam("/api/prompts")).toEqual({
    prompts: [{ name: "hello", live: 1, newest: 1 }],
  });
  for (const url of ["/api/usage", "/api/evals", "/api/datasets"]) {
    expect((await ask("GET", url, undefined, named)).statusCode, url).toBe(200);
  }
});

test("only an admin can act for a team by naming it", async () => {
  const [one, other] = [await aTeam(), await aTeam()];
  await ask("PUT", "/api/routes/secret", { policy: "fastest" }, { "x-tomato-team": other.id });
  const named = { "x-tomato-team": other.id };
  const routesWith = (headers: Record<string, string>, more = {}) =>
    app.inject({ url: "/api/routes", headers, ...more });

  expect((await routesWith(named)).statusCode).toBe(401);
  // With a team's own key, the name of another counts for nothing.
  const own = await routesWith({ ...named, authorization: `Bearer ${one.key}` });
  expect(own.json().routes).toHaveLength(1);
  // An admin who names no team has none.
  expect((await routesWith({}, { cookies })).statusCode).toBe(401);
  for (const id of [randomUUID(), "nonsense"]) {
    expect((await routesWith({ "x-tomato-team": id }, { cookies })).statusCode).toBe(404);
  }
});

test.each<[Method, string]>([
  ["GET", ""],
  ["POST", ""],
  ["GET", "/:id"],
  ["PATCH", "/:id"],
  ["POST", "/:id/keys"],
  ["PATCH", "/:id/keys/:key"],
  ["DELETE", "/:id/keys/:key"],
])("nobody can %s teams%s without logging in", async (method, path) => {
  const { id, key, read } = await aTeam();
  const before = await read();
  const url = `/api/admin/teams${path}`.replace(":id", id).replace(":key", before.keys[0].id);
  const payload = method === "GET" ? {} : { payload: { name: aName(), rpm: 1 } };
  for (const headers of [{}, { authorization: `Bearer ${key}` }]) {
    expect((await app.inject({ method, url, headers, ...payload })).statusCode).toBe(401);
  }
  expect(await read()).toEqual(before);
});
