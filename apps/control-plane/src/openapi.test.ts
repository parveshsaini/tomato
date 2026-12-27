import { randomBytes } from "node:crypto";
import { createTestDatabase } from "@tomato/db/testing";
import type { InjectOptions } from "fastify";
import { afterAll, beforeAll, expect, test } from "vitest";
import { openapi } from "./openapi.ts";
import { createControlPlane } from "./server.ts";

const adminPassword = randomBytes(12).toString("hex");
const routes: string[] = [];

type Operation = {
  tags: string[];
  security?: object[];
  parameters?: { name: string; in: string; example?: string }[];
  requestBody?: { content: { "application/json": { example?: object } } };
};

const operations = Object.entries(openapi.paths).flatMap(([path, methods]) =>
  Object.entries(methods as Record<string, Operation>).map(([method, operation]) => ({
    ...{ name: `${method.toUpperCase()} ${path}`, path, method, operation },
  })),
);

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let app: ReturnType<typeof createControlPlane>;

beforeAll(async () => {
  database = await createTestDatabase();
  app = createControlPlane({ db: database.db, evalHooksEnabled: true, adminPassword });
  app.addHook("onRoute", ({ method, url }) => {
    routes.push(`${method} ${url.replace(/:(\w+)/g, "{$1}")}`);
  });
  await app.ready();
});

afterAll(async () => {
  await app.close();
  await database.drop();
});

test("every address of the control plane is described, and no other", () => {
  const forPeopleOrMcp = /^HEAD |^GET \/($|page\/|playground|openapi)| \/mcp$/;
  const real = routes.filter((name) => !forPeopleOrMcp.test(name));
  const described = operations
    .map(({ name }) => name)
    .filter((name) => !/ \/(v1|agent)\//.test(name));

  expect(real.length).toBeGreaterThan(20);
  expect(described.sort()).toEqual(real.sort());
});

test("every example works, from top to bottom", async () => {
  const headers: Record<string, string> = {};
  /** The IDs that the replies gave, which the next addresses need. */
  const ids: Record<string, string> = {};
  const skipped: string[] = [];

  for (const { name, path, method, operation } of operations) {
    // What went to a model leaves a trace, and here nothing does. Logging out ends the others.
    if (/ \/(v1|agent)\/|traces|logout/.test(name)) {
      skipped.push(name);
      continue;
    }
    const [tag = ""] = operation.tags;
    const url = path.replace(/\{(\w+)\}/g, (_all, param) => {
      const described = operation.parameters?.find((one) => one.name === param);
      return described?.example ?? ids[`${tag} ${param}`] ?? "missing";
    });
    const example = operation.requestBody?.content["application/json"].example;
    const payload = path.endsWith("/login") ? { password: adminPassword } : example;
    const response = await app.inject({ method, url, headers, payload } as InjectOptions);
    expect(response.statusCode, `${name}: ${response.body}`).toBe(200);

    const reply = response.json();
    if (path === "/api/eval/team") headers.authorization = `Bearer ${reply.api_key}`;
    const cookie = response.headers["set-cookie"];
    if (cookie) headers.cookie = String(cookie).split(";")[0] ?? "";
    if (reply.id) ids[`${tag} id`] = reply.id;
    if (reply.keys) ids[`${tag} key`] = reply.keys[0].id;
  }
  expect(skipped).toHaveLength(10);
});
