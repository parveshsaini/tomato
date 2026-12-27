import { expect, test } from "vitest";
import { periodNames, periods, readPeriod } from "./periods.ts";

// 01:47:03 on the 5th in India, and still the 4th in London.
const now = new Date("2026-03-04T20:17:03Z");

test.each([
  ["last-hour", "2026-03-04T19:20:00.000Z", "2026-03-04T20:17:03.001Z"],
  ["today", "2026-03-04T18:30:00.000Z", "2026-03-04T20:17:03.001Z"],
  ["yesterday", "2026-03-03T18:30:00.000Z", "2026-03-04T18:30:00.000Z"],
  ["last-7-days", "2026-02-26T18:30:00.000Z", "2026-03-04T20:17:03.001Z"],
  ["last-30-days", "2026-02-03T18:30:00.000Z", "2026-03-04T20:17:03.001Z"],
] as const)("%s begins and ends with the clock in India", (name, from, to) => {
  const period = readPeriod(name, now);
  expect([period.from.toISOString(), period.to.toISOString()]).toEqual([from, to]);
});

test("each period makes a chart that can be read", () => {
  for (const name of periodNames) {
    const { from, to } = readPeriod(name, now);
    const pieces = (to.getTime() - from.getTime()) / 60_000 / periods[name].stepMinutes;
    expect(pieces, name).toBeLessThanOrEqual(31);
  }
});
