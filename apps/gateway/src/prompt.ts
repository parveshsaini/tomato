import { type Database, findPromptVersion, type Team } from "@tomato/db";
import { fillIn, variablesIn } from "@tomato/shared/prompt";
import type { ChatRequest, ParsedRequest } from "./chat-request.ts";
import { ApiError } from "./errors.ts";
import type { Notes } from "./trace.ts";

/**
 * Puts the prompt that a request names before its messages. We read it with every request, so a
 * promotion counts from the next one on.
 */
export async function addPrompt(
  { prompt, ...request }: Omit<ParsedRequest, "user">,
  { db, team, trace }: { db: Database; team: Team; trace: Notes },
): Promise<ChatRequest> {
  if (!prompt) return request;

  const { name, version, variables = {} } = prompt;
  const found = await findPromptVersion(db, { teamId: team.id, name, version }).catch((cause) => {
    throw new ApiError(503, "We can't read prompts right now. Please try again.", { cause });
  });
  if (!found) {
    const [wanted, param] = version ? [`version ${version}`, "version"] : ["live version", "name"];
    throw new ApiError(400, `Your team has no prompt "${name}" with a ${wanted}`, {
      ...{ code: "prompt_not_found", param: `prompt.${param}` },
    });
  }
  trace.prompt = name;
  trace.promptVersion = found.version;

  // Its own fields only, because every object also has a "constructor".
  const missing = variablesIn(found.text).filter((one) => !Object.hasOwn(variables, one));
  if (missing.length > 0) {
    const message = `Version ${found.version} of the prompt "${name}" needs a value for: ${missing.join(", ")}`;
    throw new ApiError(400, message, {
      ...{ code: "prompt_variable_missing", param: `prompt.variables.${missing[0]}` },
    });
  }
  const content = fillIn(found.text, variables);
  if (content === undefined) {
    throw new ApiError(413, "The values of the variables are too long", {
      ...{ code: "prompt_too_long", param: "prompt.variables" },
    });
  }
  return { ...request, messages: [{ role: "system", content }, ...request.messages] };
}
