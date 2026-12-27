import type { AbTests, Policy, Routes } from "@tomato/db";
import { type Turn, takeTurn } from "./ab-test.ts";
import type { RankedProvider } from "./providers.ts";

/** A provider, and why it has its place in line. */
export type Choice = { provider: RankedProvider; reason: string };

/**
 * Decides who answers, and who takes over if that fails. The `user` only matters if the route has an
 * A/B test running.
 */
export function chooseProviders(
  model: string,
  { routes, abTests }: { routes: Routes; abTests: AbTests },
  providers: RankedProvider[],
  speeds: Speeds,
  user = "",
): { route?: string; line: Choice[]; turn?: Turn } {
  // Before the names of models, so that a route is never ignored without a word.
  const route = routes.has(model) ? model : "default";
  const policy = routes.get(route) ?? "cheapest";
  const cost = orders[policy];
  const ranked = providers.toSorted((a, b) => cost(a, speeds) - cost(b, speeds));

  const named = route === model ? undefined : providers.find((one) => one.model === model);
  const test = named ? undefined : abTests.get(route);
  const turn = test && takeTurn(test, user);
  // If we don't have its model, the policy decides, and the test counts that as the work of another.
  const first = named ?? providers.find((one) => one.model === turn?.model);
  const line = first ? [first, ...ranked.filter((one) => one !== first)] : ranked;
  return {
    ...{ route: named ? undefined : route, turn },
    line: line.map((provider, place) => ({
      provider,
      reason: place > 0 ? "fallback" : named ? "named" : first ? "A/B test" : policy,
    })),
  };
}

/** The lowest number goes first. */
const orders: Record<Policy, (provider: RankedProvider, speeds: Speeds) => number> = {
  // What we send is usually longer than what comes back, because it holds the whole conversation.
  cheapest: ({ price }) => 3 * price.input + price.output,
  fastest: ({ model }, speeds) => speeds.of(model),
  "best-quality": ({ quality }) => -quality,
};

export type Speeds = ReturnType<typeof createSpeeds>;

/** Remembers how long each model lately took to begin its answer. */
export function createSpeeds() {
  const recent = new Map<string, { ms: number; at: number }>();
  const lately = (model: string) => {
    const known = recent.get(model);
    return known && performance.now() - known.at < 5 * 60_000 ? known.ms : undefined;
  };

  return {
    /** Moves the average a fifth of the way, so that one slow answer doesn't decide alone. */
    record(model: string, ms: number) {
      const before = lately(model) ?? ms;
      recent.set(model, { ms: before + (ms - before) / 5, at: performance.now() });
    },
    /** Milliseconds. Without a recent answer it is 0, so the model gets a turn and is measured. */
    of: (model: string) => lately(model) ?? 0,
  };
}

/**
 * The words in `X-Tomato-Chaos: fail-provider=openai`. A provider named there counts as failing for
 * this request. Any list works, and so does sending the header more than once.
 */
export function readChaos(header: string | string[] = "") {
  return new Set(
    String(header)
      .toLowerCase()
      .match(/[\w-]+/g),
  );
}
