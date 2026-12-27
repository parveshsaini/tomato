import { redactText } from "@tomato/guardrails/redact";
import { toMicros } from "@tomato/shared/money";
import { name } from "@tomato/shared/name";
import { z } from "zod";

const holdsNoPersonalData = (text: string) => redactText(text) === text;

/** Names end up in traces, which hold no personal data. */
export const safeName = name.refine(holdsNoPersonalData, "This looks like personal data");

/** A text that we store and show as it is. */
export const safeText = z
  .string()
  .refine((text) => text.trim() !== "", "This is empty")
  .refine((text) => !text.includes("\0"), "Postgres can't store a null character")
  .refine(
    holdsNoPersonalData,
    "This holds what looks like a phone number, an email address, an Aadhaar number or a PAN",
  );

const topic = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .refine((text) => !text.includes("\0"), "Postgres can't store a null character")
  .transform(redactText);

export const topics = z.array(topic).max(50);

// Missing and null both mean "no limit". Zero means "nothing allowed", so never test for truth.
export const limits = {
  rpm: z.int32().min(0),
  budget_inr: z.number().min(0).max(1_000_000_000),
  budget_tokens: z.int().min(0),
};

export const inMicros = (rupees: number | null | undefined) =>
  rupees === null || rupees === undefined ? null : toMicros(rupees);
