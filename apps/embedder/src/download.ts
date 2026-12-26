// Downloads the models, if they aren't here yet.
import { getFiles } from "./files.ts";

await Promise.all([getFiles("all-MiniLM-L6-v2"), getFiles("nli-deberta-v3-xsmall")]);
