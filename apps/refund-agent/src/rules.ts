// The shop's rules for refunds. The code decides by them, and the model gets the same ones in words.

/** Hours after the delivery in which a customer can complain. */
export const hoursToComplain = 48;

/** An order may be this many minutes late before we pay for it. */
export const minutesAllowed = 30;

/** Rupees for one order. Beyond that, a human decides. */
export const mostPerOrder = 1000;

export const deliveryFee = "Delivery fee";

export const reasons = ["missing", "wrong item", "spoiled or damaged", "late"] as const;

export type Reason = (typeof reasons)[number];

export const rulesInWords = `- An item that was missing, wrong, spoiled or damaged: its full price.
- A delivery more than ${minutesAllowed} minutes late: the delivery fee, and nothing else.
- Only for delivered orders, and within ${hoursToComplain} hours of the delivery.
- Each item is refunded once.
- Up to ₹${mostPerOrder.toLocaleString("en-IN")} for one order. A human decides about more.
- Nothing for a change of mind, or for food that arrived as ordered but wasn't liked.`;
