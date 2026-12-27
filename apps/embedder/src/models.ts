import { Tokenizer } from "@huggingface/tokenizers";
import type { Tensor } from "onnxruntime-node";
import { getFiles, type ModelName } from "./files.ts";

// The library reports how it is used to Microsoft, unless it finds this when it is loaded. So it is
// loaded here and not by an import above, which would come first.
process.env.ORT_DISABLE_TELEMETRY = "1";
const onnx = await import("onnxruntime-node");

export type Models = Awaited<ReturnType<typeof loadModels>>;

/** Two small models that run on this computer. Together they need about 400 MB of memory. */
export async function loadModels() {
  const [embedder, judge] = await Promise.all([
    load("all-MiniLM-L6-v2"),
    load("nli-deberta-v3-xsmall"),
  ]);

  return {
    /** Turns a text into 384 numbers. Texts with a similar meaning get similar numbers. */
    async embed(text: string) {
      return toUnitLength(average(await embedder.run([[text]])));
    },

    /**
     * How surely each text follows from the other, from 0 to 1. Unlike the similarity of two
     * vectors, this notices swapped words, because the model reads both texts together.
     */
    async compare(a: string, b: string) {
      const scores = await judge.run([
        [a, b],
        [b, a],
      ]);
      return Math.min(...rows(scores).map(entailment));
    },
  };
}

type Texts = [string, string?];

async function load(name: ModelName) {
  const { weights, tokenizer: vocabulary, tokenizerConfig } = await getFiles(name);
  const tokenizer = new Tokenizer(vocabulary, tokenizerConfig);
  const session = await onnx.InferenceSession.create(weights, {
    // One processor each. With two, answers took longer under load, because the gateway needs them.
    intraOpNumThreads: 1,
  });
  const padding = tokenizer.token_to_id("[PAD]") ?? 0;

  return {
    async run(inputs: Texts[]): Promise<Tensor> {
      const encoded = inputs.map(([text, text_pair]) =>
        tokenizer.encode(text, { text_pair, return_token_type_ids: true }),
      );
      const longest = Math.max(...encoded.map(({ ids }) => ids.length));
      const tensor = (lists: number[][], filler: number) => {
        const all = lists.flatMap((list) => [
          ...list,
          ...Array<number>(longest - list.length).fill(filler),
        ]);
        return new onnx.Tensor("int64", BigInt64Array.from(all.map(BigInt)), [
          lists.length,
          longest,
        ]);
      };
      const feeds: Record<string, Tensor> = {
        input_ids: tensor(
          encoded.map(({ ids }) => ids),
          padding,
        ),
        attention_mask: tensor(
          encoded.map(({ attention_mask }) => attention_mask),
          0,
        ),
        token_type_ids: tensor(
          encoded.map(({ token_type_ids }) => token_type_ids),
          0,
        ),
      };
      // The models don't all take the same inputs.
      const wanted = session.inputNames.map((input) => [input, feeds[input]]);
      const [result] = Object.values(await session.run(Object.fromEntries(wanted)));
      if (!result) throw new Error(`${name} gave no result`);
      return result;
    },
  };
}

/** Splits a tensor along its first side: one row for each text or pair. */
function rows({ data, dims: [count = 1] }: Tensor) {
  const numbers = Array.from(data as Float32Array);
  const size = numbers.length / count;
  return Array.from({ length: count }, (_, i) => numbers.slice(i * size, (i + 1) * size));
}

/** One list of numbers for the whole text, out of one for each word. */
function average({ data, dims }: Tensor) {
  const [, words = 1, size = 1] = dims;
  const numbers = data as Float32Array;
  return Array.from({ length: size }, (_, place) => {
    let sum = 0;
    for (let word = 0; word < words; word++) sum += numbers[word * size + place] ?? 0;
    return sum / words;
  });
}

/** With six decimals, which is as exact as the model is. JavaScript would write out 17 digits. */
function toUnitLength(vector: number[]) {
  const length = Math.hypot(...vector);
  return vector.map((number) => Number((number / length).toFixed(6)));
}

/** The model's own order is: contradicts, follows, neither. Turns its scores into a share of 1. */
function entailment(scores: number[]) {
  const shares = scores.map(Math.exp);
  return (shares[1] ?? 0) / shares.reduce((sum, share) => sum + share, 0);
}
