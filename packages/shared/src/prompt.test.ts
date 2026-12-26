import { describe, expect, test } from "vitest";
import { brokenPlace, fillIn, variablesIn } from "./prompt.ts";

test("finds each variable once, in the order of the text", () => {
  expect(variablesIn("{{name}} ordered {{ order_id }}. Greet {{name}}, {{ Name2}}.")).toEqual([
    "name",
    "order_id",
    "Name2",
  ]);
  expect(variablesIn("No variables, but { braces } and {one}")).toEqual([]);
});

describe("finds what looks like a variable but isn't one", () => {
  test.each([
    ["Hello {{customer name}}", "{{customer name}}"],
    ["Hello {{}}", "{{}}"],
    ["Hello {{1st}}", "{{1st}}"],
    ["Hello {{नाम}}", "{{नाम}}"],
    ["Hello {{__proto__}}", "{{__proto__}}"],
    ["Hello {{#if gold}}", "{{#if gold}}"],
    ["Hello {{name}, how are you?", "{{name}, how are you?"],
    ["{{name}} and {{", "{{"],
  ])("%j", (text, found) => {
    expect(brokenPlace(text)).toBe(found);
  });

  test("but not in a good prompt, not even one with JSON in it", () => {
    expect(brokenPlace('Hi {{name}}. Answer as {"a": {"b": "{{ b }}"}}, or {{{name}}{')).toBe(
      undefined,
    );
  });

  test("and quotes only the beginning of a long one", () => {
    expect(brokenPlace(`{{${"x ".repeat(10_000)}`)?.length).toBeLessThan(60);
  });
});

describe("fills in", () => {
  test("every place, with or without spaces", () => {
    expect(fillIn("{{a}}, {{ a }} and {{b}}", { a: "1", b: "" })).toBe("1, 1 and ");
  });

  test.each(["{{b}}", "$&", "$1", "$$", "{{a}}", "\\"])("the value %j as plain text", (value) => {
    expect(fillIn("<{{a}}|{{b}}>", { a: value, b: "secret" })).toBe(`<${value}|secret>`);
  });

  // A request of a few thousand letters could otherwise fill our memory.
  test("nothing if the values together are longer than a million characters", () => {
    const text = "{{a}}".repeat(1000);

    expect(fillIn(text, { a: "x".repeat(1000) })).toHaveLength(1_000_000);
    expect(fillIn(text, { a: "x".repeat(1001) })).toBeUndefined();
  });

  test("a long text quickly", () => {
    const text = "{{ ".repeat(20_000);
    const start = performance.now();
    fillIn(text, {});
    brokenPlace(text);
    variablesIn(`{{${" ".repeat(50_000)}`);
    expect(performance.now() - start).toBeLessThan(500);
  });
});
