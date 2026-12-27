import { rankedBars, timeChart } from "./charts.js";
import {
  at,
  call,
  filters,
  h,
  link,
  money,
  number,
  percent,
  table,
  teamName,
  time,
  top,
} from "./html.js";
import { modelOf } from "./icons.js";

const shownTeams = 8;

/** How Tomato is doing: speed, errors, and what each team spends. */
export async function dashboard(wanted) {
  const { period = "today", team } = wanted;
  const content = h("div", { class: "content" });
  const screen = h(
    "div",
    {},
    top(
      { title: "Dashboard", about: "Traffic, latency and spend across the gateway" },
      await filters("dashboard", wanted),
    ),
    content,
  );

  async function load() {
    const query = new URLSearchParams({ period, ...(team && { team }) });
    const stats = await call(`/api/admin/stats?${query}`);
    content.replaceChildren(...show(stats, wanted));
  }
  await load();

  // Fresh numbers, but not while somebody is reading a chart or a table.
  const timer = setInterval(() => {
    const busy =
      document.hidden || content.querySelector("details[open], .plot:hover, .plot :focus");
    if (!busy) load().catch(() => {});
  }, 10_000);
  return { screen, leave: () => clearInterval(timer) };
}

function show(stats, wanted) {
  const { totals, steps, teams, models, reasons, step_minutes: minutes } = stats;
  const requests = (outcome) => link("requests", { ...wanted, outcome });
  const label = minutes < 6 * 60 ? at.clock : at.day;
  const long = minutes < 24 * 60 ? at.dayAndClock : at.day;
  const perDay = (24 * 60) / minutes;
  const shared = { label, long, labelEach: label === at.day ? perDay : 1 };
  const looked = totals.cache.hits + totals.cache.misses;

  return [
    h(
      "ul",
      { class: "tiles" },
      tile(
        "Requests",
        number(totals.requests),
        `${number(totals.answered)} answered by a model`,
        requests(),
      ),
      tile(
        "Error rate",
        percent(totals.error_rate),
        `${number(totals.failed)} failed`,
        requests("failed"),
      ),
      tile("Latency p50", time(totals.p50_ms), "half are faster"),
      tile("Latency p95", time(totals.p95_ms), "95% are faster"),
      tile("Spend", money(totals.spent_inr), `${number(totals.tokens)} tokens`),
      tile(
        "Cache hit rate",
        percent(totals.cache.hit_rate),
        `${number(totals.cache.hits)} of ${number(looked)} looked up`,
        requests("saved"),
      ),
      tile("Fallbacks", number(totals.rescued), "after a provider failed", requests("rescued")),
    ),
    h(
      "div",
      { class: "charts" },
      timeChart({
        ...shared,
        title: "Requests",
        kind: "columns",
        format: number,
        whole: true,
        series: [
          { name: "Answered by a model", color: "blue" },
          { name: "Served from cache", color: "aqua" },
          { name: "Refused, or the caller left", color: "violet" },
          { name: "Failed", color: "red" },
        ],
        points: steps.map((one) => ({
          at: one.at,
          values: [one.answered, one.cache.hits, one.refused, one.failed],
        })),
      }),
      timeChart({
        ...shared,
        title: "Latency",
        note: "Of answers from a model. Cached ones are much faster.",
        kind: "lines",
        format: time,
        axis: (ms) => (ms > 0 && ms < 1000 ? `${ms} ms` : `${ms / 1000} s`),
        series: [
          { name: "p95", color: "orange" },
          { name: "p50", color: "blue" },
        ],
        points: steps.map((one) => ({ at: one.at, values: [one.p95_ms, one.p50_ms] })),
      }),
      timeChart({
        ...shared,
        title: "Spend",
        kind: "columns",
        format: money,
        series: [{ name: "Spent", color: "blue" }],
        points: steps.map((one) => ({ at: one.at, values: [one.spent_inr] })),
      }),
      rankedBars({
        title: "Spend by team",
        rows: withOthers(teams).map((one) => ({
          name: one.others ? `${number(one.others)} others` : teamName(one),
          value: one.spent_inr,
          href: one.id ? link("dashboard", { ...wanted, team: one.id }) : undefined,
        })),
        format: money,
        empty: "Nobody has spent anything in this time",
      }),
    ),
    h(
      "section",
      { class: "card" },
      h("h2", {}, "Teams"),
      table(
        [
          { name: "Team" },
          ...[
            "Requests",
            "Error rate",
            "p50",
            "p95",
            "Cache hits",
            "Tokens",
            "Spend",
            "Monthly budget",
          ].map((name) => ({ name, number: true })),
        ],
        teams
          .slice(0, 20)
          .map((one) => [
            one.id
              ? h("a", { href: link("dashboard", { ...wanted, team: one.id }) }, teamName(one))
              : teamName(one),
            number(one.requests),
            percent(one.error_rate),
            time(one.p50_ms),
            time(one.p95_ms),
            percent(one.cache.hit_rate),
            number(one.tokens),
            money(one.spent_inr),
            one.budget_inr === null ? "No limit" : money(one.budget_inr),
          ]),
      ),
      teams.length > 20 &&
        h("p", { class: "note" }, `The 20 that spent the most, of ${number(teams.length)}`),
    ),
    h(
      "div",
      { class: "charts" },
      h(
        "section",
        { class: "card" },
        h("h2", {}, "Models"),
        table(
          [
            { name: "Model" },
            { name: "Provider" },
            ...["Calls", "Failed", "p50", "p95", "Spend"].map((name) => ({ name, number: true })),
          ],
          models.map((one) => [
            modelOf(one.model),
            one.provider,
            number(one.attempts),
            percent(one.failed / one.attempts),
            time(one.p50_ms),
            time(one.p95_ms),
            money(one.spent_inr),
          ]),
        ),
        h(
          "p",
          { class: "note" },
          "Latency until the answer begins. One request can call several models.",
        ),
      ),
      h(
        "section",
        { class: "card" },
        h("h2", {}, "Unanswered requests"),
        table(
          [{ name: "Status" }, { name: "Reason" }, { name: "Requests", number: true }],
          reasons.map((one) => [
            String(one.status),
            one.error ? h("code", {}, one.error) : one.status === 499 ? "The caller left" : "–",
            number(one.requests),
          ]),
          { empty: "Every request was answered" },
        ),
      ),
    ),
  ];
}

function tile(name, value, note, href) {
  const inside = [
    h("span", { class: "name" }, name),
    h("strong", {}, value),
    h("span", { class: "note" }, note),
  ];
  return h(
    "li",
    {},
    href ? h("a", { class: "tile", href }, inside) : h("div", { class: "tile" }, inside),
  );
}

/** The first few, and all others in one. */
function withOthers(teams) {
  const spent = teams.filter((one) => one.spent_inr > 0);
  if (spent.length <= shownTeams) return spent;
  const rest = spent.slice(shownTeams - 1);
  const sum = rest.reduce((all, one) => all + one.spent_inr, 0);
  return [...spent.slice(0, shownTeams - 1), { others: rest.length, spent_inr: sum }];
}
