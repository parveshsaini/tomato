import { randomUUID } from "node:crypto";
import { createTeam, findTeam, saveSpend, saveTraces } from "@tomato/db";
import { createTestDatabase } from "@tomato/db/testing";
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vitest";
import { createControlPlane } from "./server.ts";

const adminPassword = randomUUID();
let database: Awaited<ReturnType<typeof createTestDatabase>>;
let app: ReturnType<typeof createControlPlane>;

beforeAll(async () => {
  database = await createTestDatabase();
  app = createControlPlane({ db: database.db, evalHooksEnabled: false, adminPassword });
});
afterEach(() => void vi.useRealTimers());
afterAll(async () => {
  await app.close();
  await database.drop();
});

const logIn = (password: unknown, to = app, headers = {}) =>
  to.inject({ method: "POST", url: "/api/admin/login", headers, payload: { password } });

/** Asks as someone who just logged in. */
async function ask(url: string) {
  const [login] = (await logIn(adminPassword)).cookies;
  return app.inject({ url, cookies: { [login?.name ?? ""]: login?.value ?? "" } });
}

const guarded = [
  "/api/admin/teams",
  "/api/admin/stats",
  "/api/admin/traces",
  `/api/admin/traces/${randomUUID()}`,
];

test.each(guarded)("nobody sees %s without logging in", async (url) => {
  const key = await createTeam(database.db, {});
  const until = Date.now() + 60_000;
  const wrong = [
    {},
    { authorization: `Bearer ${key}` },
    { cookie: "tomato_admin=" },
    { cookie: `tomato_admin=${until}.` },
    { cookie: `tomato_admin=${until}.${"A".repeat(43)}` },
  ];
  for (const headers of wrong) {
    expect((await app.inject({ url, headers })).statusCode, JSON.stringify(headers)).toBe(401);
  }
  expect((await ask(url)).statusCode).not.toBe(401);
});

test("the cookie can't be read by a script or sent by another website", async () => {
  const cookieOver = async (protocol?: string) => {
    const headers = protocol ? { "x-forwarded-proto": protocol } : {};
    return (await logIn(adminPassword, app, headers)).headers["set-cookie"];
  };
  const plain = await cookieOver();
  expect(plain).toMatch(/^tomato_admin=\S+; Path=\/; Max-Age=43200; HttpOnly; SameSite=Strict$/);
  expect(await cookieOver("https")).toMatch(/; HttpOnly; SameSite=Strict; Secure$/);
  expect(plain).not.toContain(adminPassword);
});

test.each([
  ["another", randomUUID()],
  ["none", ""],
  ["one that isn't text", { $ne: 1 }],
])("refuses a wrong password: %s", async (_name, password) => {
  const response = await logIn(password);
  expect(response.statusCode).toBe(401);
  expect(response.headers).not.toHaveProperty("set-cookie");
});

test("a login ends after twelve hours, and nobody can make it longer", async () => {
  const [login] = (await logIn(adminPassword)).cookies;
  const asking = (value = "") =>
    app.inject({ url: "/api/admin/teams", cookies: { tomato_admin: value } });
  const [until, signature] = login?.value.split(".") ?? [];

  expect((await asking(`${Number(until) + 1}.${signature}`)).statusCode).toBe(401);
  vi.useFakeTimers({ toFake: ["Date"], now: Number(until) - 1 });
  expect((await asking(login?.value)).statusCode).toBe(200);
  vi.setSystemTime(Number(until));
  expect((await asking(login?.value)).statusCode).toBe(401);
});

test("logging out takes the cookie away", async () => {
  const response = await app.inject({ method: "POST", url: "/api/admin/logout" });
  expect(response.headers["set-cookie"]).toMatch(/^tomato_admin=; Path=\/; Max-Age=0;/);
});

test("a new password ends every login", async () => {
  const other = createControlPlane({
    ...{ db: database.db, evalHooksEnabled: false, adminPassword: randomUUID() },
  });
  const [login] = (await logIn(adminPassword)).cookies;
  const cookies = { tomato_admin: login?.value ?? "" };
  expect((await other.inject({ url: "/api/admin/teams", cookies })).statusCode).toBe(401);
  await other.close();
});

test("without a password nobody can log in, not even with an empty one", async () => {
  const off = createControlPlane({ db: database.db, evalHooksEnabled: false });
  for (const password of ["", "undefined", undefined]) {
    expect((await logIn(password, off)).statusCode).toBe(404);
  }
  expect((await off.inject("/api/admin/teams")).statusCode).toBe(401);
  await off.close();
});

test("when it is open to everyone, nobody has to log in, whether there is a password or not", async () => {
  for (const password of [undefined, adminPassword]) {
    const open = createControlPlane({
      ...{ db: database.db, evalHooksEnabled: false, adminPassword: password, open: true },
    });
    const made = await open.inject({
      ...{ method: "POST", url: "/api/admin/teams", payload: { name: `team-${randomUUID()}` } },
    });
    const headers = { "x-tomato-team": made.json().id };

    expect(made.statusCode).toBe(200);
    expect((await open.inject({ url: "/api/routes", headers })).statusCode).toBe(200);
    expect((await open.inject("/api/routes")).statusCode).toBe(401);
    expect((await open.inject("/api/admin/stats")).statusCode).toBe(200);
    // Whoever switches this off again must not have given a token away before.
    expect((await open.inject("/api/admin/assistant")).json()).toEqual({ token: null });
    await open.close();
  }
});

/** A team that asked some questions a minute ago. */
async function aBusyTeam() {
  const { db } = database;
  const name = `team-${randomUUID()}`;
  const team = await findTeam(db, await createTeam(db, { name, budgetMicroInr: 2_000_000 }));
  if (!team) throw new Error("There is no team");
  const save = async (count: number, more = {}) => {
    const rows = Array.from({ length: count }, (_, place) => ({
      ...{ id: randomUUID(), teamId: team.id, startedAt: new Date(Date.now() - 1000 * place) },
      ...{ status: 200, stream: false, durationMs: 100, cache: "miss" as const, ...more },
    }));
    await saveTraces(db, rows);
    return rows;
  };
  return { id: team.id, name, save };
}

test("shows the numbers of a team in rupees and shares", async () => {
  const { id, save } = await aBusyTeam();
  await save(2);
  await save(1, { cache: "exact" });
  await save(1, { status: 502, cache: null });
  await saveSpend(database.db, [
    {
      ...{ requestId: randomUUID(), attempt: 1, teamId: id, startedAt: new Date() },
      ...{ provider: "openai", model: "m", inputTokens: 7, cachedTokens: 0, cacheWriteTokens: 0 },
      ...{ outputTokens: 3, estimated: false, usdToInr: 90, costMicroInr: 1_500_000 },
    },
  ]);
  const stats = (await ask(`/api/admin/stats?period=last-hour&team=${id}`)).json();

  expect(stats.totals).toMatchObject({
    ...{ requests: 4, answered: 2, failed: 1, error_rate: 0.25, p50_ms: 100 },
    ...{ cache: { hits: 1, misses: 2, hit_rate: 1 / 3 }, spent_inr: 1.5, tokens: 10 },
  });
  expect(stats.teams).toMatchObject([{ id, budget_inr: 2, spent_inr: 1.5, requests: 4 }]);
  expect(stats.steps).toHaveLength(12);
  expect(stats).toMatchObject({ step_minutes: 5, reasons: [{ status: 502, requests: 1 }] });
});

test("a share of nothing is unknown, not zero", async () => {
  const { totals } = (await ask(`/api/admin/stats?team=${randomUUID()}`)).json();
  expect(totals).toMatchObject({ requests: 0, error_rate: null, cache: { hit_rate: null } });
});

test("turns the pages of a long list, and shows each request once", async () => {
  const { id, name, save } = await aBusyTeam();
  const saved = await save(70);
  const list = async (before = "") =>
    (await ask(`/api/admin/traces?period=last-7-days&team=${id}${before}`)).json();
  const first = await list();
  const second = await list(`&before=${first.traces.at(-1).started_at}`);

  expect([first.traces.length, first.more]).toEqual([50, true]);
  expect([second.traces.length, second.more]).toEqual([20, false]);
  const ids = [...first.traces, ...second.traces].map((one) => one.id);
  expect(ids).toEqual(saved.map((one) => one.id));
  expect(first.traces[0].team).toEqual({ id, name, is_test: false });
});

test("shows any team's request by its ID", async () => {
  const { id: teamId, save } = await aBusyTeam();
  const [saved] = await save(1);
  for (const id of [saved?.id, `chatcmpl-${saved?.id}`]) {
    const found = await ask(`/api/admin/traces/${id}`);
    expect(found.json()).toMatchObject({ id: saved?.id, team: { id: teamId } });
  }
  for (const id of [randomUUID(), "nonsense"]) {
    expect((await ask(`/api/admin/traces/${id}`)).statusCode).toBe(404);
  }
});

test.each([
  "stats?period=forever",
  "stats?team=mine",
  "traces?outcome=odd",
  "traces?before=soon",
  "traces?session=1",
])("refuses a filter that it doesn't know: %s", async (query) => {
  expect((await ask(`/api/admin/${query}`)).statusCode).toBe(400);
});

test("sends the screens, and nothing else from their folder", async () => {
  const html = await app.inject("/");
  expect(html.headers["content-type"]).toBe("text/html; charset=utf-8");
  expect(html.headers["content-security-policy"]).toContain("default-src 'self'");
  // A file that nobody lists would be missing only once somebody opens the page.
  const loaded = new Set<string>();
  const load = async (path: string) => {
    if (loaded.has(path)) return;
    loaded.add(path);
    const { statusCode, body } = await app.inject(path);
    expect(statusCode, path).toBe(200);
    for (const [, name] of body.matchAll(/from "\.\/(.+?)"/g)) await load(`/page/${name}`);
  };
  for (const [, path = ""] of html.body.matchAll(/(?:src|href)="(\/page\/.+?)"/g)) await load(path);
  expect([...loaded]).toContain("/page/charts.js");
  for (const path of ["/page/index.html", "/page/../package.json", "/page/%2e%2e/package.json"]) {
    expect((await app.inject(path)).statusCode, path).toBe(404);
  }
});
