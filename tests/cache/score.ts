// Prints what the cache would do with our pairs of questions at each threshold, with and without its
// other checks. Run `pnpm score-cache` after changing a model or a rule. It is free.
import { readFile } from "node:fs/promises";
import { loadModels } from "../../apps/embedder/src/models.ts";
import { minAgreement } from "../../apps/gateway/src/cache.ts";
import { isShortQuestion, mayMeanTheSame } from "../../apps/gateway/src/same-question.ts";

type Pair = { same: boolean; a: string; b: string };
type Scored = { same: boolean; similarity: number; rules: boolean; model: boolean };

const files = ["pairs.json", "unseen-pairs.json"];
const lists = await Promise.all(
  files.map(
    async (file): Promise<Pair[]> =>
      JSON.parse(await readFile(`${import.meta.dirname}/${file}`, "utf8")),
  ),
);
const { embed, compare } = await loadModels();
const scored: Scored[] = [];
for (const { same, a, b } of lists.flat()) {
  const [one, other] = [await embed(a), await embed(b)];
  scored.push({
    same,
    similarity: one.reduce((sum, number, i) => sum + number * (other[i] ?? 0), 0),
    rules: isShortQuestion(a) && isShortQuestion(b) && mayMeanTheSame(a, b),
    model: (await compare(a, b)) >= minAgreement,
  });
}

const checks: Record<string, (pair: Scored) => boolean> = {
  "similarity alone": () => true,
  "with the rules": ({ rules }) => rules,
  "with the second model": ({ model }) => model,
  "with both": ({ rules, model }) => rules && model,
};
const count = (same: boolean) => scored.filter((pair) => pair.same === same).length;
console.log(`Wrong answers served, of ${count(false)}, and rewordings found, of ${count(true)}\n`);
console.log(["Threshold", ...Object.keys(checks)].map((name) => name.padEnd(22)).join(""));
for (const threshold of [0.5, 0.6, 0.65, 0.7, 0.75, 0.8, 0.85, 0.9, 0.95]) {
  const cells = Object.values(checks).map((passes) => {
    const hits = scored.filter((pair) => pair.similarity >= threshold && passes(pair));
    const right = hits.filter(({ same }) => same).length;
    return `${hits.length - right} / ${right}`;
  });
  console.log([threshold.toFixed(2), ...cells].map((cell) => cell.padEnd(22)).join(""));
}
