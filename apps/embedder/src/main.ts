import { prettifyError, z } from "zod";
import { loadModels } from "./models.ts";
import { createEmbedder } from "./server.ts";

const settings = z
  .object({
    PORT: z.coerce.number().default(4020),
    // Containers set 0.0.0.0. Anywhere else, only this computer should reach us.
    HOST: z.string().default("localhost"),
  })
  .safeParse(process.env);
if (!settings.success) throw new Error(prettifyError(settings.error));
const { PORT, HOST } = settings.data;

// Before we listen, so that nobody waits for the models.
const app = createEmbedder(await loadModels(), { logger: true });
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => void app.close());

await app.listen({ port: PORT, host: HOST });
