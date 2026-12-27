import { connect, ensureTeam } from "@tomato/db";
import { prettifyError, z } from "zod";
import { agentTeam } from "./agent-team.ts";
import { createControlPlane } from "./server.ts";

const settings = z
  .object({
    DATABASE_URL: z.string().min(1),
    EVAL_HOOKS_ENABLED: z.stringbool().default(false),
    /** The refund agent's key. Whoever runs Tomato makes it up, and both get it. */
    AGENT_API_KEY: z.string().min(32).optional(),
    /** Opens the admin screens. Without it, they are off. */
    ADMIN_PASSWORD: z.string().min(16, "Use 16 characters or more").optional(),
    /** Opens them to everyone, without a password. For a demo. */
    OPEN_DASHBOARD: z.stringbool().default(false),
    PORT: z.coerce.number().default(4001),
    // Containers set 0.0.0.0. Anywhere else, only this computer should reach us.
    HOST: z.string().default("localhost"),
  })
  .safeParse(process.env);
if (!settings.success) throw new Error(prettifyError(settings.error));
const { DATABASE_URL, AGENT_API_KEY, PORT, HOST } = settings.data;

const db = connect(DATABASE_URL);
if (AGENT_API_KEY) await ensureTeam(db, AGENT_API_KEY, agentTeam);
const app = createControlPlane({
  db,
  evalHooksEnabled: settings.data.EVAL_HOOKS_ENABLED,
  adminPassword: settings.data.ADMIN_PASSWORD,
  open: settings.data.OPEN_DASHBOARD,
  agentKey: AGENT_API_KEY,
  logger: true,
});
app.addHook("onClose", () => db.$client.end());

for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => void app.close());

await app.listen({ port: PORT, host: HOST });
