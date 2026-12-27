import { setTimeout as sleep } from "node:timers/promises";
import type { Case, Dataset } from "@tomato/shared/dataset";
import { z } from "zod";
import type { Output } from "./grade.ts";

const reply = z.object({
  model: z.string(),
  choices: z
    .array(
      z.object({
        message: z.object({
          content: z.string().nullish(),
          tool_calls: z
            .array(z.object({ function: z.object({ name: z.string(), arguments: z.string() }) }))
            .nullish(),
        }),
      }),
    )
    .min(1),
});

const refusal = z.object({ error: z.object({ code: z.string().nullable() }) });

type Question = {
  url: string;
  key: string;
  runId: string;
  content: Dataset;
  one: Case;
  prompt: { name: string; version: number };
  model: string;
  signal: AbortSignal;
};

type Asked = { requestId?: string } & ({ output: Output } | { error: string });

/** Milliseconds to wait before each new try. */
const waits = [1000, 5000];

/**
 * Asks one question as any customer would, but only the model we want to know about. An answer from
 * the cache or from another provider would give it a mark that isn't its own.
 */
export async function ask(question: Question): Promise<Asked> {
  for (const wait of waits) {
    const { mayPass, ...asked } = await askOnce(question);
    if (!mayPass) return asked;
    await sleep(wait, undefined, { signal: question.signal });
  }
  const { mayPass, ...asked } = await askOnce(question);
  return asked;
}

async function askOnce(question: Question): Promise<Asked & { mayPass?: boolean }> {
  const { url, key, runId, content, one, prompt, model, signal } = question;
  let response: Response;
  let body: unknown;
  try {
    response = await fetch(`${url}/v1/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
        "x-tomato-cache": "skip",
        "x-tomato-fallback": "off",
        "x-tomato-session": runId,
      },
      body: JSON.stringify({
        ...content.request,
        model,
        messages: one.messages,
        prompt: { ...prompt, variables: { ...content.variables, ...one.variables } },
      }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(90_000)]),
    });
    body = await response.json().catch(() => undefined);
  } catch (error) {
    signal.throwIfAborted();
    // Without its message, which could quote the question.
    return {
      error: `no reply (${error instanceof Error ? error.name : "unknown"})`,
      mayPass: true,
    };
  }

  const requestId = z.uuid().safeParse(response.headers.get("x-request-id")).data;
  if (!response.ok) {
    const code = refusal.safeParse(body).data?.error.code ?? "no reason";
    const mayPass =
      (response.status === 429 || response.status >= 500) &&
      response.headers.get("x-should-retry") !== "false";
    return { requestId, error: `${response.status} ${code}`, mayPass };
  }
  const { success, data } = reply.safeParse(body);
  if (!success) return { requestId, error: "a reply that we can't read" };
  if (data.model !== model) return { requestId, error: `${data.model} answered instead` };

  const { content: text, tool_calls: calls } = (data.choices[0] as (typeof data.choices)[0])
    .message;
  return {
    requestId,
    output: {
      text: text ?? "",
      calls: (calls ?? []).map(({ function: { name, arguments: input } }) => ({
        name,
        arguments: parseJson(input),
      })),
    },
  };
}

/** Broken JSON is no crash, but a wrong answer. */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text || "{}");
  } catch {
    return text;
  }
}
