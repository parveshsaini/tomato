import { redactText } from "@tomato/guardrails/redact";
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
