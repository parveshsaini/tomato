import { expect, test } from "vitest";
import { isShortQuestion, mayMeanTheSame } from "./same-question.ts";

test.each([
  ["How do I cancel?", true],
  ["My food is late. What can I do? ", true],
  ['Can I say "no onions?"', true],
  ["kab aayega??", true],
  ["Translate our refund policy.", false],
  ["Is this safe? Answer with one word.", false],
  ["", false],
  ["?", true],
  [`${"a".repeat(199)}?`, true],
  [`${"a".repeat(200)}?`, false],
])("a short question: %j is %s", (text, expected) => {
  expect(isShortQuestion(text)).toBe(expected);
});

test.each([
  ["What is the status of order TOM-1042?", "What is the status of order TOM-1043?"],
  ["What is the status of order 1042?", "What is the status of order 10420?"],
  ["Is delivery free above ₹199?", "Is delivery free above ₹99?"],
  ["Is delivery free above ₹199?", "Is delivery free above $199?"],
  ["Is delivery free above ₹199?", "Is delivery free below ₹199?"],
  ["Is a tip of ₹1,299.50 fine?", "Is a tip of ₹1,299.05 fine?"],
  ["Is a refund possible within 24 hours?", "Is a refund possible within 24 days?"],
  ["Is a 20% discount possible?", "Is a 20 rupee discount possible?"],
  ["Is it -5 degrees?", "Is it 5 degrees?"],
  ["Can I order for two?", "Can I order for three?"],
  ["Can I use two coupons on one order?", "Can I use one coupon on two orders?"],
  ["Is this dish vegetarian?", "Is this dish not vegetarian?"],
  ["Can I cancel?", "Can't I cancel?"],
  ["Can I cancel?", "Can’t I cancel?"],
  ["Can I cancel after dispatch?", "Can I cancel before dispatch?"],
  ["What is the refund for Gold members?", "What is the refund for Silver members?"],
  ["Is Gold cheaper than Silver?", "Is Silver cheaper than Gold?"],
  ["Do you deliver in Mumbai?", "Do you deliver in Navi Mumbai?"],
  ["Do you deliver in Mumbai?", "Do you deliver?"],
  ["Is my order delivered?", "Will my order be delivered?"],
  ["Order cancel karne pe paisa milega?", "Order cancel nahi kiya toh paisa milega?"],
  ["Kya aaj delivery free hai?", "Kya kal delivery free hai?"],
  // One other word, one more, or one less.
  ["Is the invoice paid?", "Is the invoice payable?"],
  ["How do I lock my account?", "How do I unlock my account?"],
  ["Is it cheaper to buy or to rent?", "Is it cheaper to buy or to lease?"],
  ["Lunch is included?", "Dinner is included?"],
  ["Is the biryani spicy?", "Is the chicken biryani spicy?"],
  ["Do you have pizza?", "Do you have pizza bases?"],
  ["How many days do I have left?", "How many days have I taken?"],
  ["How do I delete my saved card?", "What's the way to remove my saved card?"],
  // Someone else does it.
  ["Is the driver waiting for me?", "Am I waiting for the driver?"],
  ["Does the restaurant pay the rider?", "Is it the rider who has the restaurant pay?"],
  ["Is it fine if my flight is delayed?", "Is it fine if I delay my flight?"],
  ["Must I sign the contract today?", "May I sign the contract today?"],
  ["Do I have to verify my email?", "Am I able to verify my email?"],
])("not the same: %s / %s", (a, b) => {
  expect(mayMeanTheSame(a, b)).toBe(false);
  expect(mayMeanTheSame(b, a)).toBe(false);
});

test.each([
  ["How do I cancel my order?", "What's the way to cancel my order?"],
  ["Is there a fee above ₹199?", "Do you charge a fee for orders over ₹199?"],
  ["Is a refund possible in 24 hours?", "Can I get a refund in 24 hours, please?"],
  ["Do you deliver to Koramangala?", "Can I order food to Koramangala?"],
  ["Do you deliver to Koramangala?", "do you deliver to koramangala?"],
  ["Can I pay for two orders?", "Is it possible to pay for 2 orders?"],
  ["Do I have to have an account?", "Must I have an account?"],
  ["How do I cancel?", "how do i cancel??"],
  ["The app keeps crashing. What should I do?", "What can I do if the app keeps crashing?"],
  ["Can I bring my dog with me?", "Is it okay if I bring my dog?"],
])("possibly the same: %s / %s", (a, b) => {
  expect(mayMeanTheSame(a, b)).toBe(true);
  expect(mayMeanTheSame(b, a)).toBe(true);
});
