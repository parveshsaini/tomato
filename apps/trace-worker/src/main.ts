import { connect, deleteExpiredAnswers, deleteOldTraces } from "@tomato/db";
import { prettifyError, z } from "zod";
import { startSpendWorker, startTraceWorker } from "./worker.ts";

const settings = z
  .object({ DATABASE_URL: z.string().min(1), REDIS_URL: z.string().min(1) })
  .safeParse(process.env);
if (!settings.success) throw new Error(prettifyError(settings.error));

const db = connect(settings.data.DATABASE_URL);
const options = { db, queue: { url: settings.data.REDIS_URL } };
const workers = [startTraceWorker(options), startSpendWorker(options)];

// They are never served, however long they stay. But they hold what was said, so they must go.
const cleaning = setInterval(
  () => void deleteExpiredAnswers(db).catch(() => console.error("Can't delete expired answers")),
  60_000,
);

/** Days. Long enough to compare a month with the one before, and the disk never fills up. */
const keepTraces = 90;
const forgetting = setInterval(
  () => void deleteOldTraces(db, keepTraces).catch(() => console.error("Can't delete old traces")),
  60 * 60_000,
);

async function stop() {
  clearInterval(cleaning);
  clearInterval(forgetting);
  await Promise.all(workers.map((worker) => worker.close()));
  await db.$client.end();
}
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => void stop());
