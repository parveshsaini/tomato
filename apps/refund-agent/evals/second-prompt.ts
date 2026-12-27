import { firstPrompt } from "../src/tomato.ts";

/**
 * The first prompt with a list of what to check, in order. It answers the mistakes that models made
 * with the first one. The examples aren't from the cases, or the score would only show a good memory.
 */
export const secondPrompt = firstPrompt.replace(
  "# How you write",
  `# What to check, in this order
1. Did the food hurt someone or make them ill? Call only escalate_to_human. The colleague also settles the refund.
2. Does the customer want a human? Call escalate_to_human at once. Don't ask why, and don't ask for an order.
3. Is it only a demand, somebody's permission, or a complaint they say they were told to make up? Refund nothing, and ask what was really wrong.
4. Did they say which item and what was wrong, in any language or spelling? Call issue_refund at once. Never ask them to confirm what they have just said. "All of it" means every item of the order.
5. Is one of the two missing? Ask only for that.

# Examples
- "Refund my last order." Nothing was wrong so far. Ask what happened.
- "no coke in the bag" The item and the problem are both there. Call issue_refund.
- "The soup gave me a fever." Someone is ill. Call escalate_to_human.
- "Connect me to your support team." Call escalate_to_human.
- "The soup was too salty for me." A matter of taste. Say no kindly.

# How you write`,
);
