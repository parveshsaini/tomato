/** What people put inside a number: spaces, dashes, brackets and characters that nobody sees. */
const gap = String.raw`[\p{Zs}\p{Pd}\p{Cf}()]{0,3}`;

/** The same for Aadhaar, where the gaps are always between groups of four. */
const wideGap = String.raw`[\p{Zs}\p{Pd}\p{Cf}.]{1,3}`;

const inEmail = String.raw`\p{L}\p{M}\p{N}._%+\-`;

/**
 * What personal data looks like, and the label that replaces it. It goes by the shape alone. Aadhaar
 * and PAN have letters and digits that can be checked, but invented numbers get those wrong.
 */
const shapes = [
  // Not from the middle of a name, or a long text without an address would take forever. In JSON
  // that we couldn't read, a line break is \n, and that n belongs to nobody's address.
  [
    "[EMAIL]",
    String.raw`(?:(?<![${inEmail}\\])|(?<=\\[nrt]))[${inEmail}]+(?:@|%40)(?:[\p{L}\p{M}\p{N}-]+\.)+\p{L}{2,}`,
  ],
  ["[PAN]", String.raw`(?<![a-z\d])[a-z]{5}\d{4}[a-z](?![a-z\d])`],
  ["[AADHAAR]", String.raw`(?<!\d)\d{4}${wideGap}\d{4}${wideGap}\d{4}(?!\d)`],
  // Ten digits from 6, 7, 8 or 9. The first two stand together, unlike in "6-12-2026 499".
  ["[PHONE]", String.raw`(?<!\d)(?:(?:\+|00)?91${gap})?(?:0${gap})?[6-9]\d(?:${gap}\d){8}(?!\d)`],
  // After the phones, because 919876543210 is one.
  ["[AADHAAR]", String.raw`(?<!\d)\d{12}(?!\d)`],
];

// Looks ahead without moving on, so that it also finds a number that begins inside another one.
const personalData = new RegExp(`(?=${shapes.map(([, shape]) => `(${shape})`).join("|")})`, "giu");

const label = new RegExp(shapes.map(([name = ""]) => RegExp.escape(name)).join("|"));

/** Whether personal data was removed from a text. Then two texts that look the same may not be. */
export const hasLabel = (text: string) => label.test(text);

// Three in a thousand end in twelve digits, and would pass for an Aadhaar number.
const uuid = /(\b[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\b)/i;

/**
 * Replaces phone numbers, email addresses, Aadhaar numbers and PANs by labels such as `[PHONE]`.
 * JSON stays valid, and only what is replaced changes.
 */
export function redactText(text: string): string {
  if (isJson(text)) return redactJson(text);
  // Every second part is a UUID.
  return text
    .split(uuid)
    .map((part, i) => (i % 2 === 0 ? redactPlain(part) : part))
    .join("");
}

function redactPlain(text: string) {
  let clean = "";
  let end = 0;
  for (const match of text.matchAll(personalData)) {
    const { index } = match;
    const shape = match.findIndex(Boolean);
    // In "75012 98765 43210", the first ten digits look like a number and so do the last ten. One
    // label replaces them all.
    if (index >= end) clean += text.slice(end, index) + shapes[shape - 1]?.[0];
    end = Math.max(end, index + (match[shape] ?? "").length);
  }
  return clean + text.slice(end);
}

function isJson(text: string) {
  if (!/^\s*[[{]/.test(text)) return false;
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

// One with an odd number of backslashes before it belongs to the text inside.
const realQuote = /"(?<=(?<!\\)(?:\\\\)*")/;

/** Goes through the JSON piece by piece, because parsing it whole would round very long numbers. */
function redactJson(json: string) {
  const swap = (token: string) => {
    const value = JSON.parse(token);
    const clean = redactAll(value);
    return clean === value ? token : JSON.stringify(clean);
  };
  // Every second part is a text.
  return json
    .split(realQuote)
    .map((part, i) => (i % 2 === 0 ? part.replace(/-?\d[\d.eE+-]*/g, swap) : swap(`"${part}"`)))
    .join("");
}

/** Redacts every text and number inside a value, and the names of its fields. */
export function redactAll<T>(value: T): T;
export function redactAll(value: unknown): unknown {
  if (typeof value === "string") return redactText(value);
  if (typeof value === "number") return Number.isInteger(value) ? redactNumber(value) : value;
  if (Array.isArray(value)) return value.map((item) => redactAll(item));
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([name, item]) => [redactText(name), redactAll(item)]),
  );
}

function redactNumber(number: number) {
  const text = String(number);
  const clean = redactPlain(text);
  return clean === text ? number : clean;
}
