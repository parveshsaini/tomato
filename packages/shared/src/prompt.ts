/** A place in a prompt that each request fills in, such as `{{customer_name}}`. */
const place = /\{\{\s*([a-z]\w*)\s*\}\}/gi;

/** The names of a prompt's variables, each of them once. */
export function variablesIn(text: string) {
  return [...new Set(Array.from(text.matchAll(place), ([, name = ""]) => name))];
}

/** The first `{{` that doesn't begin a variable. The model would get to see it as it stands. */
export function brokenPlace(text: string) {
  return /\{\{(?:[^}]{0,40}\}\}|.{0,40})/s.exec(text.replace(place, " "))?.[0];
}

/** A text can repeat a variable, so a short request could become one that fills our memory. */
const longestValues = 1_000_000;

/**
 * Fills in every place at once, so that a value is never searched for places itself. Undefined if
 * the values are too long.
 */
export function fillIn(text: string, values: Record<string, string>) {
  const valueFor = (name = "") => values[name] ?? "";
  let length = 0;
  for (const [, name] of text.matchAll(place)) length += valueFor(name).length;
  if (length > longestValues) return undefined;
  return text.replace(place, (_, name: string) => valueFor(name));
}
