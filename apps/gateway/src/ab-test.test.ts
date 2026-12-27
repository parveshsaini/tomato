import { expect, test } from "vitest";
import { takeTurn } from "./ab-test.ts";

const one = { id: "one", modelA: "model-a", modelB: "model-b", percentB: 50 };
const users = Array.from({ length: 5000 }, (_, i) => `customer-${i}`);
const shareOfB = (test: typeof one) =>
  users.filter((user) => takeTurn(test, user).option === "b").length / users.length;

test("a user gets the same option each time", () => {
  for (const user of users.slice(0, 50)) {
    expect(takeTurn(one, user)).toEqual(takeTurn(one, user));
  }
});

test.each([1, 10, 50, 99])("%i of a hundred users get model B", (percentB) => {
  expect(Math.abs(shareOfB({ ...one, percentB }) - percentB / 100)).toBeLessThan(0.02);
});

test("the model belongs to the option", () => {
  const models = users.map((user) => takeTurn(one, user));

  for (const { option, model } of models) expect(model).toBe(`model-${option}`);
  expect(new Set(models.map(({ option }) => option))).toEqual(new Set(["a", "b"]));
});

test("the next test mixes the users again", () => {
  // Otherwise the same people would always be the first to try something new.
  const both = users.filter(
    (user) => takeTurn(one, user).option === takeTurn({ ...one, id: "two" }, user).option,
  );

  expect(Math.abs(both.length / users.length - 0.5)).toBeLessThan(0.03);
});
