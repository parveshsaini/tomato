import { z } from "zod";
import { createAgent } from "./server.ts";

const settings = z
  .object({
    TOMATO_URL: z.url().transform((url) => url.replace(/\/+$/, "")),
    AGENT_API_KEY: z.string().min(1),
    PORT: z.coerce.number().default(4030),
    // Containers set 0.0.0.0. Anywhere else, only this computer should reach us.
    HOST: z.string().default("localhost"),
  })
  .safeParse(process.env);
if (!settings.success) throw new Error(z.prettifyError(settings.error));
const { TOMATO_URL, AGENT_API_KEY, PORT, HOST } = settings.data;

const app = createAgent({ url: TOMATO_URL, apiKey: AGENT_API_KEY, logger: true });

for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => void app.close());

await app.listen({ port: PORT, host: HOST });
