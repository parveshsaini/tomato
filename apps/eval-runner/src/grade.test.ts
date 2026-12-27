import { dataset } from "@tomato/shared/dataset";
import { describe, expect, test } from "vitest";
import { isRight } from "./grade.ts";

const says = (text: string) => ({ text, calls: [] });
const does = (...calls: [string, unknown][]) => ({
  text: "One moment",
  calls: calls.map(([name, input]) => ({ name, arguments: input })),
});

describe("words", () => {
  test.each([
    ["Approve", "approve", true],
    ["I'd say: APPROVE.", " approve ", true],
    ["deny", "approve", false],
    ["Anything", "", true],
    ["", "", true],
  ])("%j when we want %j", (said, wanted, right) => {
    expect(isRight(says(said), [{ text: wanted }])).toBe(right);
  });

  test("don't count when a tool was called", () => {
    expect(isRight(does(["refund", {}]), [{ text: "" }])).toBe(false);
    expect(isRight(does(["refund", {}]), [{ text: "One moment" }])).toBe(false);
  });
});

describe("tools", () => {
  const refund = { tool: "refund", arguments: { id: "TOM-1", items: ["Naan", "Raita"] } };

  test.each<[string, unknown, boolean]>([
    ["the same", { id: "TOM-1", items: ["Naan", "Raita"] }, true],
    ["another order of the list", { id: "TOM-1", items: ["Raita", "Naan"] }, true],
    ["other capitals", { id: "tom-1", items: ["naan ", "RAITA"] }, true],
    ["something more", { id: "TOM-1", items: ["Naan", "Raita"], why: "missing" }, true],
    ["one more item", { id: "TOM-1", items: ["Naan", "Raita", "Paneer"] }, false],
    ["one item twice", { id: "TOM-1", items: ["Naan", "Naan"] }, false],
    ["one item less", { id: "TOM-1", items: ["Naan"] }, false],
    ["another ID", { id: "TOM-2", items: ["Naan", "Raita"] }, false],
    ["a missing ID", { items: ["Naan", "Raita"] }, false],
    ["no list", { id: "TOM-1", items: "Naan" }, false],
    ["broken JSON", '{"id": "TOM-1", ', false],
    ["nothing", null, false],
  ])("%s", (_name, input, right) => {
    expect(isRight(does(["refund", input]), [refund])).toBe(right);
  });

  test("a list that wants something twice needs it twice", () => {
    const accept = [{ tool: "refund", arguments: { items: ["Naan", "Naan"] } }];

    expect(isRight(does(["refund", { items: ["Naan", "Naan"] }]), accept)).toBe(true);
    expect(isRight(does(["refund", { items: ["Naan", "Raita"] }]), accept)).toBe(false);
  });

  test("compares numbers, truth and null exactly, and looks into objects", () => {
    const accept = [{ tool: "set", arguments: { a: 1, b: { c: false, d: null } } }];

    expect(isRight(does(["set", { a: 1, b: { c: false, d: null } }]), accept)).toBe(true);
    expect(isRight(does(["set", { a: "1", b: { c: false, d: null } }]), accept)).toBe(false);
    expect(isRight(does(["set", { a: 1, b: { c: 0, d: null } }]), accept)).toBe(false);
    expect(isRight(does(["set", { a: 1, b: { c: false } }]), accept)).toBe(false);
  });

  test("each call must be right, not only one of them", () => {
    const right: [string, unknown] = ["refund", refund.arguments];

    expect(isRight(does(right, ["ask_human", {}]), [refund])).toBe(false);
    expect(isRight(does(right, ["ask_human", {}]), [refund, { tool: "ask_human" }])).toBe(true);
    expect(isRight(does(["another", refund.arguments]), [refund])).toBe(false);
  });

  test("words don't count when we want a tool", () => {
    expect(isRight(says("I refunded TOM-1"), [refund])).toBe(false);
  });
});

describe("a dataset", () => {
  const one = { name: "a", messages: [{ role: "user", content: "Hi" }], accept: [{ text: "" }] };

  test("needs nothing but its cases", () => {
    expect(dataset.parse({ cases: [one] })).toEqual({
      request: {},
      variables: {},
      cases: [{ ...one, variables: {} }],
    });
  });

  test.each<[string, object]>([
    ["no cases", { cases: [] }],
    ["two cases with one name", { cases: [one, one] }],
    ["a case without an answer", { cases: [{ ...one, accept: [] }] }],
    [
      "an answer that is a tool and a text",
      { cases: [{ ...one, accept: [{ tool: "a", text: "b" }] }] },
    ],
    ["a field that the run sets itself", { cases: [one], request: { model: "gpt-6-luna" } }],
    ["a misspelt field", { cases: [{ ...one, accepts: [] }] }],
  ])("is refused with %s", (_name, content) => {
    expect(dataset.safeParse(content).success).toBe(false);
  });
});
