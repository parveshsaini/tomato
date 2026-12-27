import type { AddressInfo } from "node:net";
import { compareReply, embedReply, longestText } from "@tomato/shared/embedder";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { loadModels, type Models } from "./models.ts";
import { createEmbedder } from "./server.ts";

const cleanUps: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanUp of cleanUps.splice(0)) await cleanUp();
});

async function start(models: Models) {
  const app = createEmbedder(models);
  cleanUps.push(() => app.close());
  await app.listen({ port: 0, host: "127.0.0.1" });
  const { port } = app.server.address() as AddressInfo;
  return (path: string, body: unknown, signal?: AbortSignal) =>
    fetch(`http://127.0.0.1:${port}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal,
    });
}

describe("with the real models", () => {
  let models: Models;
  // The first time, it downloads them.
  beforeAll(async () => {
    models = await loadModels();
  }, 120_000);

  test("similar questions get similar numbers, and other ones don't", async () => {
    const post = await start(models);
    const embed = async (text: string) =>
      embedReply.parse(await (await post("/embed", { text })).json()).vector;
    const similarity = async (a: string, b: string) => {
      const [one, other] = [await embed(a), await embed(b)];
      return one.reduce((sum, number, i) => sum + number * (other[i] ?? 0), 0);
    };

    expect(await similarity("How do I cancel?", "How do I cancel?")).toBeCloseTo(1, 5);
    // Measured with another library, so this also checks how we use the model.
    expect(
      await similarity("How do I cancel my order?", "What's the way to cancel my order?"),
    ).toBeCloseTo(0.977, 2);
    expect(await similarity("How do I cancel my order?", "Is the soup spicy?")).toBeLessThan(0.3);
  });

  // The gateway sends them on to Postgres twice in one query.
  test("the numbers have no more digits than they need", async () => {
    const post = await start(models);
    const reply = await (await post("/embed", { text: "How do I cancel?" })).text();

    expect(reply.length).toBeLessThan(4500);
  });

  test("two questions agree only if each follows from the other", async () => {
    const post = await start(models);
    const agreement = async (a: string, b: string) =>
      compareReply.parse(await (await post("/compare", { a, b })).json()).agreement;

    expect(
      await agreement("How do I cancel my order?", "What's the way to cancel my order?"),
    ).toBeGreaterThan(0.95);
    // By similarity, these are nearly the same: 0.99.
    expect(
      await agreement("Is Gold cheaper than Silver?", "Is Silver cheaper than Gold?"),
    ).toBeLessThan(0.1);
  });

  test("the longest text fits, in any script", async () => {
    const post = await start(models);
    for (const letter of ["a ", "?", "क", "😀"]) {
      const text = letter.repeat(longestText / letter.length);
      expect((await post("/embed", { text })).status).toBe(200);
      expect((await post("/compare", { a: text, b: text })).status).toBe(200);
    }
    // Eight long texts take up to five seconds while other tests run.
  }, 30_000);
});

const quick: Models = { embed: async () => [1], compare: async () => 1 };

test.each([
  ["/embed", {}],
  ["/embed", { text: "" }],
  ["/embed", { text: "secret ".repeat(longestText) }],
  ["/compare", { a: "secret" }],
  ["/compare", { a: "secret", b: 1 }],
])("%s refuses %j, without repeating it", async (path, body) => {
  const response = await (await start(quick))(path, body);

  expect(response.status).toBe(400);
  expect(await response.text()).not.toContain("secret");
});

test("works on one text at a time, and leaves out callers who have given up", async () => {
  const seen: string[] = [];
  let finish = () => {};
  const embed = (text: string) => {
    seen.push(text);
    return new Promise<number[]>((resolve) => {
      finish = () => resolve([1]);
    });
  };
  const post = await start({ ...quick, embed });
  const first = post("/embed", { text: "first" });
  await vi.waitFor(() => expect(seen).toEqual(["first"]));
  const gone = post("/embed", { text: "gone" }, AbortSignal.timeout(100));
  await expect(gone).rejects.toThrow();
  const last = post("/embed", { text: "last" });
  // A comparison doesn't wait for them.
  expect((await post("/compare", { a: "a", b: "b" })).status).toBe(200);
  expect(seen).toEqual(["first"]);

  finish();
  expect((await first).status).toBe(200);
  await vi.waitFor(() => expect(seen).toEqual(["first", "last"]));
  finish();
  expect((await last).status).toBe(200);
});

test("a model that fails doesn't stop the next text", async () => {
  const embed = vi.fn().mockRejectedValueOnce(new Error("out of memory")).mockResolvedValue([1]);
  const post = await start({ ...quick, embed });

  expect((await post("/embed", { text: "one" })).status).toBe(500);
  expect((await post("/embed", { text: "two" })).status).toBe(200);
});
