// Opens many streams at once, and prints what the gateway adds to each request.
import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    streams: { type: "string", default: "50" },
    seconds: { type: "string", default: "30" },
    // People read an answer before they ask again. Without a pause, 50 streams are far more load.
    pause: { type: "string", default: "1000" },
    paid: { type: "boolean", default: false },
  },
});
const [target] = positionals;
const [streams, seconds, pause] = [values.streams, values.seconds, values.pause].map(Number);
if (!target || !streams || !seconds || pause === undefined || Number.isNaN(pause)) {
  console.error(
    "Usage: pnpm load <url> [--streams 50] [--seconds 30] [--pause <milliseconds>] [--paid]",
  );
  process.exit(2);
}
const url = target.replace(/\/+$/, "");

type Trace = { first_token_ms: number | null; attempts: { duration_ms: number }[] };

const team = await fetch(`${url}/api/eval/team`, { method: "POST" });
if (!team.ok) throw new Error(`Can't create a team: ${team.status} ${await team.text()}`);
const authorization = `Bearer ${(await team.json()).api_key}`;

const { model } = await ask(randomUUID());
if (!model?.startsWith("mock-") && !values.paid) {
  console.error(`${model} answered, which costs money. Add --paid if you mean it.`);
  process.exit(2);
}

/** Milliseconds until the first word and until the end, as the caller sees them. */
const seen = { first: [] as number[], whole: [] as number[] };
const problems = new Map<string, number>();
const sessions = Array.from({ length: streams }, () => randomUUID());
const started = Date.now();
const end = started + seconds * 1000;

await Promise.all(
  sessions.map(async (session, place) => {
    // Not all in the same millisecond, which no real callers do.
    await sleep((place / streams) * Math.min(1000, pause || 100));
    while (Date.now() < end) {
      const { problem, first, whole } = await ask(session).catch((error: Error) => ({
        ...{ problem: `${error.message}: ${error.cause ?? ""}`, first: undefined, whole: 0 },
      }));
      if (problem || first === undefined) {
        const reason = problem ?? "no words";
        problems.set(reason, (problems.get(reason) ?? 0) + 1);
      } else {
        seen.first.push(first);
        seen.whole.push(whole);
      }
      await sleep(pause * (0.5 + Math.random()));
    }
  }),
);
const took = (Date.now() - started) / 1000;

// The worker needs a moment to write the last traces.
await sleep(3000);
const added: number[] = [];
for (const session of sessions) {
  const path = `/api/traces?session=${session}`;
  const reply = await fetch(url + path, { headers: { authorization } });
  const { traces = [] }: { traces?: Trace[] } = await reply.json();
  for (const { first_token_ms: first, attempts } of traces) {
    // What is left after the time that we waited for providers is our own.
    if (first !== null) added.push(first - attempts.reduce((sum, one) => sum + one.duration_ms, 0));
  }
}

const count = seen.first.length;
console.log(`${streams} streams for ${seconds} s, with about ${pause} ms between requests`);
console.log(`${count} answers, ${(count / took).toFixed(0)} each second\n`);
const heading = ["Milliseconds", "p50", "p95", "p99", "longest"];
print(heading);
print(["Added by the gateway", ...sumUp(added)]);
print(["First word, for the caller", ...sumUp(seen.first)]);
print(["Whole answer, for the caller", ...sumUp(seen.whole)]);
console.log(`\nWent wrong: ${[...problems.values()].reduce((sum, one) => sum + one, 0)}`);
for (const [reason, times] of problems) console.log(`  ${times} times: ${reason}`);
process.exit(problems.size > 0 || count === 0 ? 1 : 0);

/** One streamed request, with a new question each time, so that no saved answer helps. */
async function ask(session: string) {
  const start = performance.now();
  // Only letters. Digits could look like a phone number, which would be removed.
  const shop = Array.from(randomBytes(8), (byte) => String.fromCharCode(97 + (byte % 26))).join("");
  const response = await fetch(`${url}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization, "x-tomato-session": session },
    body: JSON.stringify({
      ...{ model: "auto", stream: true, max_completion_tokens: 100 },
      messages: [
        { role: "system", content: "You help customers of a food delivery app. Be brief." },
        { role: "user", content: `Is the restaurant ${shop} open on Monday?` },
      ],
    }),
  });
  if (!response.ok || !response.body) {
    const problem = `status ${response.status}, ${codeIn(await response.text())}`;
    return { problem, model: undefined, first: undefined, whole: 0 };
  }
  let text = "";
  let first: number | undefined;
  const decoder = new TextDecoder();
  for await (const piece of response.body) {
    text += decoder.decode(piece, { stream: true });
    if (/"content":"[^"]/.test(text)) first ??= performance.now() - start;
  }
  return {
    problem: text.includes("data: [DONE]") ? undefined : `the stream broke off, ${codeIn(text)}`,
    model: /"model":"([^"]+)"/.exec(text)?.[1],
    ...{ first, whole: performance.now() - start },
  };
}

/** Without one, it isn't our error, but one of the network or of the proxy. */
function codeIn(text: string) {
  return /"code":"(\w+)"/.exec(text)?.[1] ?? "without a code";
}

function sumUp(times: number[]) {
  const sorted = times.toSorted((a, b) => a - b);
  // The smallest one that so many of a hundred don't exceed.
  const at = (percent: number) => sorted[Math.ceil((percent / 100) * sorted.length) - 1];
  return [at(50), at(95), at(99), sorted.at(-1)].map((ms) => ms?.toFixed(0) ?? "–");
}

function print([name = "", ...cells]: string[]) {
  console.log(name.padEnd(30) + cells.map((cell) => cell.padStart(9)).join(""));
}
