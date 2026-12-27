import {
  at,
  call,
  filters,
  h,
  link,
  money,
  number,
  select,
  table,
  teamName,
  time,
} from "./html.js";

const outcomes = [
  ["", "All"],
  ["answered", "Answered by a model"],
  ["saved", "From saved answers"],
  ["rescued", "Rescued by another provider"],
  ["refused", "Refused, or the caller left"],
  ["failed", "Failed"],
];

/** A list of requests, the newest first. */
export async function requests(wanted) {
  const { period = "today", team, outcome, session } = wanted;
  const go = (change) => {
    location.hash = link("requests", { ...wanted, ...change });
  };
  const list = h("div");
  const older = h(
    "button",
    { type: "button", class: "quiet", onclick: () => void load() },
    "Show older ones",
  );
  const found = [];

  async function load() {
    const before = found.at(-1)?.started_at;
    const query = new URLSearchParams(
      Object.entries({ period, team, outcome, session, before }).filter(([, value]) => value),
    );
    const { traces, more } = await call(`/api/admin/traces?${query}`);
    found.push(...traces);
    list.replaceChildren(listOf(found));
    older.hidden = !more;
  }
  await load();

  return {
    screen: h(
      "div",
      {},
      h(
        "div",
        { class: "top" },
        h("h1", {}, session ? "One conversation" : "Requests"),
        h(
          "div",
          { class: "filters" },
          await filters("requests", wanted),
          select("Outcome", outcomes, outcome ?? "", (value) => go({ outcome: value })),
          session &&
            h(
              "a",
              { href: link("requests", { ...wanted, session: "" }) },
              "Show all conversations",
            ),
        ),
      ),
      h("section", { class: "card" }, list, older),
    ),
  };
}

function listOf(traces) {
  return table(
    [
      { name: "Time" },
      { name: "Team" },
      { name: "Asked for" },
      { name: "Answered by" },
      { name: "Outcome" },
      ...["Took", "Tokens", "Cost"].map((name) => ({ name, number: true })),
    ],
    traces.map((one) => [
      h("a", { href: `#/requests/${one.id}` }, at.dayAndClock(one.started_at)),
      teamName(one.team),
      one.route && one.route !== "default" ? `${one.route} (route)` : (one.requested_model ?? "–"),
      one.status < 400 ? (one.model ?? "–") : "–",
      outcomeOf(one),
      time(one.duration_ms),
      number(one.prompt_tokens === null ? null : one.prompt_tokens + (one.completion_tokens ?? 0)),
      money(one.cost_inr),
    ]),
    { empty: "No requests like these in this time" },
  );
}

/** In words and with a sign, so that nobody has to know the colours or the numbers. */
export function outcomeOf({ status, error, cache, attempts }) {
  const mark = (kind, text) => h("span", { class: `mark ${kind}` }, text);
  if (status === 499) return mark("soft", "Caller left");
  if (status >= 500) return mark("bad", `✕ Failed: ${error ?? status}`);
  if (status >= 400) return mark("soft", `Refused: ${error ?? status}`);
  if (cache === "exact" || cache === "similar") return mark("good", "✓ Saved answer");
  const failed = attempts.filter((one) => one.error && one.purpose === "answer").length;
  return failed > 0 ? mark("good", "✓ Rescued") : mark("good", "✓ Answered");
}

const cacheWords = {
  exact: "Served a saved answer to the same question",
  similar: "Served a saved answer to the same question in other words",
  miss: "Looked for a saved answer, and found none",
  skip: "Didn't look for a saved answer",
};

/** Everything that we know about one request. */
export async function request(id) {
  const one = await call(`/api/admin/traces/${encodeURIComponent(id)}`);
  const longest = Math.max(1, ...one.attempts.map(({ duration_ms: ms }) => ms));
  const facts = [
    ["Time", at.exact(one.started_at)],
    [
      "Team",
      one.team
        ? h("a", { href: link("requests", { team: one.team.id }) }, teamName(one.team))
        : "Wrong key",
    ],
    ["Asked for", one.requested_model ?? "–"],
    ["Route", one.route ?? "None, because the model was named"],
    ["A/B test", one.ab_option ? `Option ${one.ab_option.toUpperCase()}` : "–"],
    ["Prompt", one.prompt ? `${one.prompt}, version ${one.prompt_version}` : "–"],
    [
      "Answered by",
      one.status < 400 ? `${one.model}${one.provider ? ` (${one.provider})` : ""}` : "–",
    ],
    [
      "Took",
      `${time(one.duration_ms)}${one.stream && one.first_token_ms !== null ? `, first words after ${time(one.first_token_ms)}` : ""}`,
    ],
    [
      "Tokens",
      one.prompt_tokens === null
        ? "–"
        : `${number(one.prompt_tokens)} in, ${number(one.completion_tokens)} out`,
    ],
    ["Cost", money(one.cost_inr)],
    ["Saved answers", cacheWords[one.cache] ?? "–"],
    [
      "Conversation",
      one.session
        ? h(
            "a",
            { href: link("requests", { session: one.session, period: "last-30-days" }) },
            "All its requests",
          )
        : "–",
    ],
    ["ID", h("code", {}, one.id)],
  ];

  return {
    screen: h(
      "div",
      {},
      h("div", { class: "top" }, h("h1", {}, "Request"), outcomeOf(one)),
      h(
        "section",
        { class: "card" },
        h(
          "dl",
          { class: "facts" },
          facts.map(([name, value]) => h("div", {}, h("dt", {}, name), h("dd", {}, value))),
        ),
      ),
      h(
        "section",
        { class: "card" },
        h("h2", {}, "Who was asked, in this order"),
        table(
          [
            { name: "Provider" },
            { name: "Model" },
            { name: "Why this one" },
            { name: "For" },
            { name: "What came of it" },
            { name: "Time" },
            { name: "", number: true },
            { name: "Cost", number: true },
          ],
          one.attempts.map((attempt) => {
            const bar = h("span", { class: `bar ${attempt.error ? "s-red" : "s-blue"}` });
            bar.style.width = `${(attempt.duration_ms / longest) * 100}%`;
            return [
              attempt.provider,
              attempt.model,
              attempt.reason,
              attempt.purpose,
              attempt.error
                ? h("span", { class: "mark bad" }, `✕ ${attempt.error}`)
                : h("span", { class: "mark good" }, "✓ Answered"),
              h("span", { class: "track" }, bar),
              time(attempt.duration_ms),
              `${money(attempt.cost_inr)}${attempt.cost_estimated ? " (estimated)" : ""}`,
            ];
          }),
          { empty: "No provider was asked" },
        ),
        h("p", { class: "note" }, "What was said is never recorded."),
      ),
    ),
  };
}
