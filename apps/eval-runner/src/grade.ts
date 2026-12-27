import type { Case } from "@tomato/shared/dataset";

/** What a model did: it said something, or called tools, or both. */
export type Output = { text: string; calls: { name: string; arguments: unknown }[] };

/**
 * Compares with the answers we accept. By code and not by another model, because then the same
 * answer always gets the same mark, and nobody has to ask how good the judge is.
 */
export function isRight({ text, calls }: Output, accept: Case["accept"]) {
  if (calls.length === 0) {
    return accept.some((one) => "text" in one && plain(text).includes(plain(one.text)));
  }
  // All of them. One right refund doesn't make up for a second one that is wrong.
  return calls.every((call) =>
    accept.some(
      (one) =>
        "tool" in one && one.tool === call.name && holds(call.arguments, one.arguments ?? {}),
    ),
  );
}

/** Whether everything that we want is there. More is fine in an object, but not in a list. */
function holds(actual: unknown, wanted: unknown): boolean {
  if (typeof wanted === "string") {
    return typeof actual === "string" && plain(actual) === plain(wanted);
  }
  if (Array.isArray(wanted)) {
    if (!Array.isArray(actual) || actual.length !== wanted.length) return false;
    const left = [...actual];
    return wanted.every((one) => {
      const place = left.findIndex((other) => holds(other, one));
      if (place >= 0) left.splice(place, 1);
      return place >= 0;
    });
  }
  if (typeof wanted === "object" && wanted !== null) {
    return (
      typeof actual === "object" &&
      actual !== null &&
      Object.entries(wanted).every(([key, value]) => holds(Object(actual)[key], value))
    );
  }
  return actual === wanted;
}

const plain = (text: string) => text.trim().toLowerCase();
