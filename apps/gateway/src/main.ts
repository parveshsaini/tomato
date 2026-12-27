import { connect } from "@tomato/db";
import { openTraceQueue } from "@tomato/shared/trace-queue";
import { prettifyError, z } from "zod";
import { openBreakers } from "./breaker.ts";
import { openCache } from "./cache.ts";
import { openLimits } from "./limits.ts";
import { readProviders } from "./providers.ts";
import { createGateway } from "./server.ts";
import { readMoneySettings } from "./settings.ts";

const settings = z
  .object({
    DATABASE_URL: z.string().min(1),
    REDIS_URL: z.string().min(1),
    EMBEDDER_URL: z.url(),
    PORT: z.coerce.number().default(4000),
    // Containers set 0.0.0.0. Anywhere else, only this computer should reach us.
    HOST: z.string().default("localhost"),
  })
  .safeParse(process.env);
if (!settings.success) throw new Error(prettifyError(settings.error));
const { DATABASE_URL, REDIS_URL, EMBEDDER_URL, PORT, HOST } = settings.data;
const { usdToInr, dailyCapMicroInr } = readMoneySettings(process.env);
const providers = readProviders(process.env);

const db = connect(DATABASE_URL);
const traces = openTraceQueue({ url: REDIS_URL });
const breakers = openBreakers({ url: REDIS_URL });
const limits = openLimits({ url: REDIS_URL, db, dailyCapMicroInr });
const cache = openCache({ db, embedderUrl: EMBEDDER_URL });
const services = { db, providers, traces, breakers, limits, cache };
// The proxy asks for our health each second.
const app = createGateway({ ...services, usdToInr, logger: true, noticeMs: 3000 });
app.addHook("onClose", async () => {
  breakers.close();
  await Promise.all([limits.close(), traces.close(), cache.close()]);
  // Last, because it takes the costs that Redis can't.
  await db.$client.end();
});

// A second signal stops us at once.
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => void app.close());

await app.listen({ port: PORT, host: HOST });
