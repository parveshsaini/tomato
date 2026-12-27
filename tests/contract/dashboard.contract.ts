import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { createTeam, expectOk, http, post } from "./client.ts";

test("the page for people opens, with everything that it loads", async () => {
  const page = await http("/");
  await expectOk(page);
  expect(page.headers.get("content-type")).toContain("text/html");
  const files = [...(await page.text()).matchAll(/(?:src|href)="(\/page\/.+?)"/g)];
  expect(files.length).toBeGreaterThan(2);
  for (const [, path = ""] of files) await expectOk(await http(path));
});

test("nobody sees all teams without logging in", async () => {
  const team = { authorization: `Bearer ${await createTeam()}` };
  const forged = { cookie: `tomato_admin=${Date.now() + 60_000}.${"A".repeat(43)}` };
  for (const path of ["teams", "stats", "traces", `traces/${randomUUID()}`]) {
    for (const headers of [{}, team, forged]) {
      expect((await http(`/api/admin/${path}`, { headers })).status, path).toBe(401);
    }
  }
});

test("nobody acts for another team by naming it", async () => {
  const named = { "x-tomato-team": randomUUID() };
  expect((await http("/api/routes", { headers: named })).status).toBe(401);
  const own = { authorization: `Bearer ${await createTeam()}` };
  await expectOk(await http("/api/routes", { headers: { ...named, ...own } }));
  expect((await post("/api/admin/teams", { name: "mine" }, own)).status).toBe(401);
});

test("an AI assistant needs a token too", async () => {
  const listTools = { jsonrpc: "2.0", id: 1, method: "tools/list" };
  const team = { authorization: `Bearer ${await createTeam()}` };
  for (const headers of [{}, team]) {
    expect((await post("/mcp", listTools, headers)).status).toBe(401);
  }
});

test("a wrong password opens nothing", async () => {
  const response = await post("/api/admin/login", { password: randomUUID() });
  // 404 where no password is set, because the screens are off there.
  expect([401, 404]).toContain(response.status);
  expect(response.headers.get("set-cookie")).toBeNull();
});
