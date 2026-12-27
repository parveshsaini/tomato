import { createHash } from "node:crypto";
import type { AbTests } from "@tomato/db";

type AbTest = NonNullable<ReturnType<AbTests["get"]>>;

/** Whose turn it was in which test. */
export type Turn = { id: string; option: "a" | "b"; model: string };

/**
 * Chooses the option for a user. The same one each time, without remembering anyone. The test's ID is
 * part of it, so that the next test mixes the users again.
 */
export function takeTurn({ id, modelA, modelB, percentB }: AbTest, user: string): Turn {
  const number = createHash("sha256").update(`${id} ${user}`).digest().readUInt32BE() % 100;
  return number < percentB
    ? { id, option: "b", model: modelB }
    : { id, option: "a", model: modelA };
}
