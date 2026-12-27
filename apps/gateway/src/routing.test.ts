import type { Policy } from "@tomato/db";
import { afterEach, describe, expect, test, vi } from "vitest";
import { fakeProviders } from "./providers.ts";
import { chooseProviders, createSpeeds, readChaos } from "./routing.ts";

const one = (name: string, input: number, output: number, quality: number) => {
  const model = `${name}-1`;
  const format = "openai" as const;
  return { name, url: "", apiKey: "", model, format, price: { input, output }, quality };
};
const providers = [one("a", 3, 15, 2), one("b", 1, 5, 1), one("c", 1, 5, 3)];

function choose(model: string, routes: Record<string, Policy> = {}, speeds = createSpeeds()) {
  const { route, line } = chooseProviders(
    model,
    { routes: new Map(Object.entries(routes)), abTests: new Map() },
    providers,
    speeds,
  );
  return { route, names: line.map(({ provider }) => provider.name).join(""), line };
}

afterEach(() => vi.useRealTimers());

describe("the order", () => {
  test("of the cheapest follows the prices, and the list where they are equal", () => {
    expect(choose("auto")).toMatchObject({ route: "default", names: "bca" });
  });

  test("of our own providers is what the page of the refund agent says", () => {
    const team = { routes: new Map(), abTests: new Map() };
    const { line } = chooseProviders("auto", team, fakeProviders("", ""), createSpeeds());

    // If this changes, change it in apps/refund-agent/page/page.js, too.
    expect(line.map(({ provider }) => provider.name)).toEqual(["openai", "claude", "gemini"]);
  });

  test("weighs the price of the answer against that of the question", () => {
    const lowInput = one("d", 1, 10, 0);
    const lowOutput = one("e", 3, 5, 0);
    const team = { routes: new Map(), abTests: new Map() };
    const { line } = chooseProviders("auto", team, [lowOutput, lowInput], createSpeeds());

    // 3 x 1 + 10 is less than 3 x 3 + 5.
    expect(line[0]?.provider.name).toBe("d");
  });

  test("of the best quality follows the scores", () => {
    expect(choose("auto", { default: "best-quality" }).names).toBe("cab");
  });

  test("of the fastest follows recent answers, and tries whoever has none", () => {
    const speeds = createSpeeds();
    const fastest = () => choose("auto", { default: "fastest" }, speeds).names;
    speeds.record("a-1", 300);
    speeds.record("b-1", 900);
    expect(fastest()).toBe("cab");
    speeds.record("c-1", 500);
    expect(fastest()).toBe("acb");
  });

  test("of the fastest forgets old answers, so that a slow provider gets another chance", () => {
    vi.useFakeTimers();
    const speeds = createSpeeds();
    for (const [i, { model }] of providers.entries()) speeds.record(model, 100 * (i + 1));
    speeds.record("c-1", 10_000);
    const fastest = () => choose("auto", { default: "fastest" }, speeds).names;
    expect(fastest()).toBe("abc");
    vi.advanceTimersByTime(4 * 60_000);
    for (const model of ["a-1", "b-1"]) speeds.record(model, 100);
    vi.advanceTimersByTime(61_000);

    expect(fastest()).toBe("cab");
  });

  test("isn't turned around by a single slow answer", () => {
    const speeds = createSpeeds();
    speeds.record("a-1", 500);
    speeds.record("a-1", 1000);

    expect(speeds.of("a-1")).toBe(600);
  });
});

describe("the name in the request", () => {
  test("puts that model first, and the others behind it by the default policy", () => {
    const { route, names, line } = choose("a-1", { default: "best-quality" });

    expect({ route, names }).toEqual({ route: undefined, names: "acb" });
    expect(line.map(({ reason }) => reason)).toEqual(["named", "fallback", "fallback"]);
  });

  test("chooses the team's route, and its policy", () => {
    const { route, names, line } = choose("support", { support: "best-quality" });

    expect({ route, names }).toEqual({ route: "support", names: "cab" });
    expect(line.map(({ reason }) => reason)).toEqual(["best-quality", "fallback", "fallback"]);
  });

  test("means the route if a model has the same name", () => {
    expect(choose("a-1", { "a-1": "cheapest" })).toMatchObject({ route: "a-1", names: "bca" });
  });

  test.each(["auto", "default", "constructor", "__proto__", "A-1"])(
    "%j uses the default route",
    (model) => {
      const { route, names } = choose(model, { default: "best-quality", support: "cheapest" });

      expect({ route, names }).toEqual({ route: "default", names: "cab" });
    },
  );
});

describe("an A/B test", () => {
  const start = (modelA: string, modelB: string, route = "default") => ({
    routes: new Map(Object.entries({ default: "best-quality", support: "best-quality" } as const)),
    abTests: new Map([[route, { id: "one", modelA, modelB, percentB: 50 }]]),
  });
  const ask = (model: string, team: ReturnType<typeof start>, user: string) => {
    const { turn, line } = chooseProviders(model, team, providers, createSpeeds(), user);
    const names = line.map(({ provider }) => provider.name).join("");
    return { turn, names, reasons: line.map(({ reason }) => reason) };
  };
  const users = Array.from({ length: 20 }, (_, i) => `customer-${i}`);

  test("puts the model of the option first, and keeps the others as stand-ins", () => {
    const seen = users.map((user) => ask("auto", start("a-1", "b-1"), user));

    for (const { turn, names, reasons } of seen) {
      expect(names).toBe(turn?.option === "a" ? "acb" : "bca");
      expect(reasons).toEqual(["A/B test", "fallback", "fallback"]);
    }
    expect(new Set(seen.map(({ names }) => names)).size).toBe(2);
  });

  test("is only for its own route", () => {
    expect(ask("auto", start("a-1", "b-1", "support"), "x")).toEqual({
      ...{ turn: undefined, names: "cab", reasons: ["best-quality", "fallback", "fallback"] },
    });
    expect(ask("support", start("a-1", "b-1", "support"), "x").turn).toBeDefined();
  });

  test("leaves whoever names a model alone", () => {
    expect(ask("c-1", start("a-1", "b-1"), "x")).toMatchObject({
      ...{ turn: undefined, names: "cab", reasons: ["named", "fallback", "fallback"] },
    });
  });

  test("with a model that we don't have leaves it to the policy, but still takes part", () => {
    const { turn, names, reasons } = ask("auto", start("gone-1", "gone-2"), "x");

    expect(turn?.model).toMatch(/^gone/);
    expect({ names, first: reasons[0] }).toEqual({ names: "cab", first: "best-quality" });
  });
});

test.each<[string | string[] | undefined, string[]]>([
  [undefined, []],
  ["fail-provider=openai", ["openai"]],
  ["fail-provider=openai,gemini", ["openai", "gemini"]],
  ["fail-provider=openai, fail-provider=gemini", ["openai", "gemini"]],
  [
    ["fail-provider=openai", "fail-provider=gemini"],
    ["openai", "gemini"],
  ],
  ["fail-provider=openai; fail-provider = gemini", ["openai", "gemini"]],
  ["Fail-Provider=OpenAI", ["openai"]],
  ['fail-provider="openai"', ["openai"]],
  ["fail-provider=openai-europe", []],
  ["fail-provider=", []],
  ["nonsense", []],
])("the chaos header %j fails %j", (header, expected) => {
  const failing = readChaos(header);

  expect(["openai", "gemini"].filter((name) => failing.has(name))).toEqual(expected);
});
