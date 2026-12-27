import { at, call, field, form, h, money, number, refresh, table, time } from "./html.js";
import { modelOf } from "./icons.js";

/** A team's A/B tests with their numbers, and a form to start one. */
export async function abTests(team, routes) {
  const own = { team: team.id };
  const [{ ab_tests: all }, { models }] = await Promise.all([
    call("/api/ab-tests", own),
    call("/api/admin/stats?period=last-30-days"),
  ]);
  const end = async ({ id, route }) => {
    if (!confirm(`End the test on ${route}? Everyone gets what the route prefers again.`)) return;
    await call(`/api/ab-tests/${id}/end`, { method: "POST", ...own });
    refresh();
  };
  const known = "models-we-know";
  const model = (name, label) =>
    field(label, h("input", { name, required: true, list: known, autocomplete: "off" }));

  return h(
    "div",
    {},
    all.map((test) => result(test, () => end(test))),
    h(
      "section",
      { class: "card" },
      h("h2", {}, "New A/B test"),
      h(
        "p",
        { class: "note" },
        "Splits the users of a route between two models, to compare them with real requests. A user gets the same model each time.",
      ),
      h(
        "datalist",
        { id: known },
        [...new Set(models.map((one) => one.model))].map((one) => h("option", { value: one })),
      ),
      form(
        [
          field(
            "Route",
            h(
              "select",
              { name: "route" },
              routes.map((name) => h("option", { value: name }, name)),
            ),
          ),
          model("model_a", "Model A"),
          model("model_b", "Model B"),
          field(
            "Users who get model B, in percent",
            h("input", {
              ...{ name: "percent_b", type: "number", min: 1, max: 99, value: 50, required: true },
            }),
            "While the test runs, this route serves no saved answers.",
          ),
        ],
        "Start test",
        async (data) => {
          const body = { ...Object.fromEntries(data), percent_b: Number(data.get("percent_b")) };
          await call("/api/ab-tests", { method: "POST", body, ...own });
          refresh();
        },
      ),
    ),
  );
}

/** One test: what each option did with its share. */
function result(test, end) {
  const few = test.options.some(({ answered }) => answered < 100);
  return h(
    "section",
    { class: "card" },
    h(
      "div",
      { class: "top" },
      h("h2", {}, `A/B test on ${test.route}`),
      test.ended_at
        ? h("span", { class: "note" }, `Ended on ${at.dayAndClock(test.ended_at)}`)
        : h("button", { type: "button", class: "quiet", onclick: end }, "End test"),
    ),
    h("p", { class: "note" }, `Started on ${at.dayAndClock(test.started_at)}`),
    table(
      [
        { name: "Option" },
        { name: "Model" },
        ...[
          ...["Users", "Requests", "Answered", "By a fallback", "Failed"],
          ...["p50", "p95", "Cost of an answer"],
        ].map((name) => ({ name, number: true })),
      ],
      test.options.map((one) => [
        one.option.toUpperCase(),
        modelOf(one.model),
        `${one.percent}%`,
        ...[one.requests, one.answered, one.fell_back, one.failed].map(number),
        ...[one.p50_ms, one.p95_ms].map(time),
        money(one.cost_inr_per_answer),
      ]),
    ),
    h(
      "p",
      { class: "note" },
      "Latency and cost are those of the option's own model, without its fallbacks.",
      few && " With fewer than 100 answers each, a difference can be chance.",
    ),
  );
}
