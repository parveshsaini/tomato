import { connect } from "@tomato/db";
import { prettifyError, z } from "zod";
import { startEvalRunner } from "./runner.ts";

const settings = z
  .object({
    DATABASE_URL: z.string().min(1),
    TOMATO_URL: z.url().transform((url) => url.replace(/\/+$/, "")),
  })
  .safeParse(process.env);
if (!settings.success) throw new Error(prettifyError(settings.error));

const db = connect(settings.data.DATABASE_URL);
const runner = startEvalRunner({ db, url: settings.data.TOMATO_URL });

async function stop() {
  await runner.close();
  await db.$client.end();
}
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => void stop());
