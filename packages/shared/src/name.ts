import { z } from "zod";

/** What a team may call its routes and prompts. */
export const name = z
  .string()
  .regex(/^[\w.-]{1,50}$/, "Use up to 50 letters, digits, dots, dashes or underscores");
