import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

/** Not in Git. The image has them inside, and everyone else downloads them once. */
const folder = join(import.meta.dirname, "../models");

/** At exact commits, so that a model can't change without our tests. Both are Apache 2.0. */
const sources = {
  "all-MiniLM-L6-v2": "Xenova/all-MiniLM-L6-v2/resolve/751bff37182d3f1213fa05d7196b954e230abad9",
  "nli-deberta-v3-xsmall":
    "Xenova/nli-deberta-v3-xsmall/resolve/2a4f614a701367a02d51389039afc998faeda637",
};

export type ModelName = keyof typeof sources;

/** Finds a model's files on this computer, and downloads the ones that are missing. */
export async function getFiles(name: ModelName) {
  const get = async (file: string) => {
    const path = join(folder, name, file);
    const isHere = await stat(path).then(
      () => true,
      () => false,
    );
    if (!isHere) await download(`https://huggingface.co/${sources[name]}/${file}`, path);
    return path;
  };
  const readJson = async (file: string) => JSON.parse(await readFile(await get(file), "utf8"));
  const [weights, tokenizer, tokenizerConfig] = await Promise.all([
    // Rounded to 8 bits, which makes them four times smaller.
    get("onnx/model_quantized.onnx"),
    readJson("tokenizer.json"),
    readJson("tokenizer_config.json"),
  ]);
  return { weights, tokenizer, tokenizerConfig };
}

async function download(url: string, path: string) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url} answered with a ${response.status}`);
  const file = Buffer.from(await response.arrayBuffer());
  await mkdir(dirname(path), { recursive: true });
  // Under another name first, so that half a file never looks like a whole one.
  const unfinished = `${path}.${process.pid}`;
  await writeFile(unfinished, file);
  await rename(unfinished, path);
}
