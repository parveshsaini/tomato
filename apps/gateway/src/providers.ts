import type { providers as names } from "@tomato/shared/providers";
import { prettifyError, z } from "zod";
import type { Provider } from "./provider.ts";

/** Dollars per million tokens. */
type Price = { input: number; output: number };

/** What a policy needs to know about a provider. */
export type RankedProvider = Provider & {
  price: Price;
  /** The price of a whole request, once its prompt is longer than this many tokens. */
  longPrompts?: { over: number; price: Price };
  /** Higher is better: the percentage right in the evals of the refund agent, over both prompts. */
  quality: number;
};

type Known = Omit<RankedProvider, "apiKey"> & {
  /** As the chaos header and the list of providers call it. */
  name: (typeof names)[number];
};

const openai: Known = {
  name: "openai",
  url: "https://api.openai.com/v1",
  model: "gpt-6-luna",
  format: "openai",
  price: { input: 0.1, output: 0.5 },
  longPrompts: { over: 272_000, price: { input: 0.2, output: 0.75 } },
  quality: 98.7,
};

const gemini: Known = {
  name: "gemini",
  url: "https://generativelanguage.googleapis.com/v1beta/openai",
  // The cheaper gemini-2.5-flash-lite often answers a tool's result with nothing at all.
  model: "gemini-3.5-flash-lite",
  format: "openai",
  price: { input: 0.3, output: 2.5 },
  quality: 95.2,
};

const claude: Known = {
  name: "claude",
  url: "https://api.anthropic.com/v1",
  model: "claude-haiku-5-5",
  format: "claude",
  price: { input: 0.1, output: 0.5 },
  longPrompts: { over: 100_000, price: { input: 0.5, output: 2.5 } },
  quality: 94.3,
};

const required = z.string().min(1);

/** Uses the fake LLM alone when its address is set, so that it never answers beside a real one. */
export function readProviders(env: NodeJS.ProcessEnv): RankedProvider[] {
  if (!env.MOCK_PROVIDER_URL) return realProviders(env);
  const fake = read(z.object({ MOCK_PROVIDER_URL: z.url(), MOCK_API_KEY: required }), env);
  return fakeProviders(fake.MOCK_PROVIDER_URL, fake.MOCK_API_KEY);
}

export function realProviders(env: NodeJS.ProcessEnv): RankedProvider[] {
  const keys = read(
    z.object({ OPENAI_API_KEY: required, GEMINI_API_KEY: required, ANTHROPIC_API_KEY: required }),
    env,
  );
  return [
    { ...openai, apiKey: keys.OPENAI_API_KEY },
    { ...gemini, apiKey: keys.GEMINI_API_KEY },
    { ...claude, apiKey: keys.ANTHROPIC_API_KEY },
  ];
}

/**
 * The fake LLM in the place of every provider. The models' names say that it isn't the real one, and
 * it speaks only OpenAI's format.
 */
export function fakeProviders(url: string, apiKey: string): RankedProvider[] {
  return [openai, gemini, claude].map((known) => {
    return { ...known, url, apiKey, model: `mock-${known.model}`, format: "openai" };
  });
}

function read<T>(schema: z.ZodType<T>, env: NodeJS.ProcessEnv): T {
  const { success, data, error } = schema.safeParse(env);
  if (!success) throw new Error(prettifyError(error));
  return data;
}
