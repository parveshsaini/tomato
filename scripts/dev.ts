import { randomBytes } from "node:crypto";
import { connect, migrate } from "@tomato/db";
import { loadModels } from "../apps/embedder/src/models.ts";
import { realProviders } from "../apps/gateway/src/providers.ts";
import { startStack } from "./stack.ts";

const { DATABASE_URL, REDIS_URL, AGENT_API_KEY, ADMIN_PASSWORD } = process.env;
if (!DATABASE_URL || !REDIS_URL) {
  throw new Error("Set DATABASE_URL and REDIS_URL in .env, as in .env.example");
}

const db = connect(DATABASE_URL);
await migrate(db);
const real = process.argv[2] === "real";
const providers = real ? realProviders(process.env) : undefined;
console.log("Loading the cache's two models. The first time, this downloads 120 MB.");
const adminPassword = ADMIN_PASSWORD || randomBytes(12).toString("base64url");
const { url } = await startStack(db, {
  queue: { url: REDIS_URL },
  port: 3000,
  logger: true,
  providers,
  agentKey: AGENT_API_KEY || undefined,
  models: await loadModels(),
  adminPassword,
});
const llm = real ? "OpenAI, Gemini and Claude, which cost money" : "the fake LLM";
console.log(`Tomato runs on ${url}, with ${llm}. Press Ctrl+C to stop.`);
console.log(`The dashboard is there too. Password: ${adminPassword}`);
