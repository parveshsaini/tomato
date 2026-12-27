import { deliveryFee } from "./rules.ts";

type SampleOrder = {
  id: string;
  /** The one in the chat, if nobody else is named. */
  customer?: string;
  /** Since the delivery. Missing if it is still on its way. */
  hoursAgo?: number;
  minutesLate?: number;
  /** Names and prices in rupees. */
  items: Record<string, number>;
  /** Paid back before the chat began. */
  refunded?: string[];
};

export const customer = "Asha";

/** One order for each kind of case that the rules know. Not ten digits, which look like a phone. */
export const sampleOrders: SampleOrder[] = [
  {
    id: "TOM-1045",
    items: { "Masala chai": 90, "Samosa (2)": 60, [deliveryFee]: 30 },
  },
  {
    id: "TOM-1042",
    hoursAgo: 2,
    items: {
      "Paneer butter masala": 320,
      "Garlic naan (2)": 120,
      "Gulab jamun": 110,
      [deliveryFee]: 40,
    },
  },
  {
    id: "TOM-1040",
    hoursAgo: 5,
    items: {
      "Chicken biryani for ten": 2400,
      "Kebab platter": 900,
      "Box of sweets": 450,
      [deliveryFee]: 60,
    },
  },
  {
    id: "TOM-1038",
    hoursAgo: 20,
    minutesLate: 55,
    items: { "Veg biryani": 260, Raita: 50, [deliveryFee]: 49 },
  },
  {
    id: "TOM-1031",
    hoursAgo: 26,
    items: { "Masala dosa": 140, "Filter coffee": 60, [deliveryFee]: 30 },
    refunded: ["Masala dosa"],
  },
  {
    id: "TOM-1019",
    hoursAgo: 12 * 24,
    items: { "Margherita pizza": 350, "Garlic bread": 150, [deliveryFee]: 40 },
  },
  {
    id: "TOM-2077",
    customer: "Ravi",
    hoursAgo: 3,
    items: { "Butter chicken": 380, [deliveryFee]: 40 },
  },
];
