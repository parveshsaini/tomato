import { expect, test } from "vitest";
import { openShop } from "../src/shop.ts";
import { firstPrompt } from "../src/tomato.ts";
import { runTool } from "../src/tools.ts";
import { dataset } from "./cases.ts";
import { secondPrompt } from "./second-prompt.ts";

// A wrong expectation would give a good model a bad mark.
test.each(dataset.cases)("the shop agrees with what we expect of: $name", ({ accept }) => {
  const mayRefuse = accept.some((one) => "text" in one);
  for (const one of accept) {
    if (!("tool" in one) || one.tool !== "issue_refund") continue;
    const shop = openShop();
    const chat = shop.openChat();
    const input = { items: ["Box of sweets"], reason: "missing", ...one.arguments };
    const result = runTool(shop, chat, one.tool, JSON.stringify(input));

    const outcome = {
      paid: "refunded_inr" in result,
      human: shop.findChat(chat)?.handedOver != null,
    };
    const { reason, items } = Object(one.arguments);
    if (mayRefuse) expect(outcome, JSON.stringify(result)).toEqual({ paid: false, human: false });
    // Without items, any will do, and the shop then says what it has.
    else if (items || reason === "late") {
      expect(outcome.paid || outcome.human, JSON.stringify(result)).toBe(true);
    }
  }
});

test("there are enough cases, and the second prompt is another one", () => {
  expect(dataset.cases.length).toBeGreaterThanOrEqual(30);
  expect(secondPrompt.length).toBeGreaterThan(firstPrompt.length);
  expect(secondPrompt).toContain("# How you write");
});
