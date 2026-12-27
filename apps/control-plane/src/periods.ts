import { startOfDay } from "@tomato/shared/period";

const minute = 60_000;
const day = 24 * 60 * minute;

/** What people can look at. Days are those of India, where Tomato's teams work. */
export const periods = {
  "last-hour": { stepMinutes: 5 },
  today: { stepMinutes: 60 },
  yesterday: { stepMinutes: 60 },
  "last-7-days": { stepMinutes: 6 * 60 },
  "last-30-days": { stepMinutes: 24 * 60 },
};

export type Period = keyof typeof periods;

export const periodNames = Object.keys(periods) as [Period, ...Period[]];

/** When a period begins and ends, seen from now. The last days include today. */
export function readPeriod(name: Period, now: Date) {
  const today = startOfDay(now).getTime();
  // India has no daylight saving time, so every day has 24 hours.
  const daysAgo = (days: number) => new Date(today - days * day);
  // Its charts show five minutes at a time, so it begins with a whole piece.
  const wholePiece = Math.floor(now.getTime() / (5 * minute)) * 5 * minute;
  const from = {
    "last-hour": new Date(wholePiece - 55 * minute),
    today: daysAgo(0),
    yesterday: daysAgo(1),
    "last-7-days": daysAgo(6),
    "last-30-days": daysAgo(29),
  }[name];
  return { from, to: name === "yesterday" ? daysAgo(0) : new Date(now.getTime() + 1) };
}
