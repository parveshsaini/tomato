import { z } from "zod";

/**
 * The longest text that the embedder takes, in characters. Its models ignore what comes after their
 * own limit, so two long texts with different endings would look the same. This is well below.
 */
export const longestText = 200;

const text = z.string().min(1).max(longestText);

/** `POST /embed` turns a text into numbers. Texts with a similar meaning get similar numbers. */
export const embedRequest = z.object({ text });
export const embedReply = z.object({ vector: z.array(z.number()).length(384) });

/** `POST /compare` says how surely each of two texts follows from the other, from 0 to 1. */
export const compareRequest = z.object({ a: text, b: text });
export const compareReply = z.object({ agreement: z.number() });
