import { evalRun, evals } from "./evals.js";
import {
  at,
  call,
  field,
  form,
  h,
  link,
  money,
  number,
  numberIn,
  refresh,
  table,
  teamName,
} from "./html.js";
import { prompt, prompts } from "./prompts.js";

/** All teams, and a form to make another. */
export async function teams() {
  const { teams: all } = await call("/api/admin/teams");
  return {
    screen: h(
      "div",
      {},
      h("div", { class: "top" }, h("h1", {}, "Teams")),
      h(
        "section",
        { class: "card" },
        table(
          [
            { name: "Team" },
            ...["Spent this month", "Budget a month"].map((name) => ({ name, number: true })),
          ],
          all.map((one) => [
            h("a", { href: `#/teams/${one.id}` }, teamName(one)),
            money(one.spent_inr),
            one.budget_inr === null ? "No limit" : money(one.budget_inr),
          ]),
          { empty: "There are no teams yet. Those of outside tests aren't listed here" },
        ),
      ),
      h(
        "section",
        { class: "card" },
        h("h2", {}, "New team"),
        form(
          [
            field("Name", h("input", { name: "name", required: true, maxlength: 60 })),
            budgetField(500),
            perMinuteField(60),
          ],
          "Create the team",
          async (data) => {
            const made = await call("/api/admin/teams", {
              method: "POST",
              body: {
                name: data.get("name"),
                budget_inr: numberIn(data, "budget"),
                rpm: numberIn(data, "rpm"),
              },
            });
            return h(
              "div",
              {},
              newKeyBox(made.api_key),
              h("p", {}, h("a", { href: `#/teams/${made.id}` }, `Open ${data.get("name")}`)),
            );
          },
        ),
      ),
    ),
  };
}

const budgetField = (value) =>
  field(
    "Budget a month, in rupees",
    h("input", { name: "budget", type: "number", min: 0, step: "any", value: value ?? "" }),
    "Empty means no limit, and 0 allows nothing.",
  );

const perMinuteField = (value) =>
  field(
    "Requests a minute, for this key",
    h("input", { name: "rpm", type: "number", min: 0, value: value ?? "" }),
    "Empty means no limit, and 0 allows nothing.",
  );

/** The only moment when anyone sees a key. */
function newKeyBox(key) {
  const copy = h(
    "button",
    {
      type: "button",
      class: "quiet",
      onclick: async () => {
        await navigator.clipboard.writeText(key);
        copy.textContent = "Copied";
      },
    },
    "Copy",
  );
  const example = `curl ${location.origin}/v1/chat/completions \\
  -H "Authorization: Bearer ${key}" \\
  -d '{"model": "auto", "messages": [{"role": "user", "content": "Hello"}]}'`;
  return h(
    "div",
    { class: "secret" },
    h("strong", {}, "The key. It is shown only now, because we store just its hash."),
    h("div", { class: "row" }, h("code", {}, key), copy),
    h("p", { class: "note" }, "Try it:"),
    h("pre", {}, example),
  );
}

const parts = {
  settings: { name: "Settings", open: settings },
  keys: { name: "Keys", open: keys },
  routes: { name: "Routes", open: routes },
  prompts: { name: "Prompts", open: (one, name) => (name ? prompt(one, name) : prompts(one)) },
  evals: { name: "Evals", open: (one, id) => (id ? evalRun(one, id) : evals(one)) },
};

/** One team, with a tab for each thing that can be set. */
export async function team(id, part = "settings", ...rest) {
  const one = await call(`/api/admin/teams/${encodeURIComponent(id)}`);
  const open = parts[part] ?? parts.settings;
  const { leave, screen } = await open.open(one, ...rest);
  return {
    leave,
    screen: h(
      "div",
      {},
      h(
        "div",
        { class: "top" },
        h("h1", {}, teamName(one)),
        h(
          "div",
          { class: "filters" },
          h("a", { href: link("dashboard", { team: id, period: "last-7-days" }) }, "Its dashboard"),
          h("a", { href: link("requests", { team: id }) }, "Its requests"),
        ),
      ),
      h(
        "nav",
        { class: "tabs", "aria-label": "About this team" },
        Object.entries(parts).map(([place, { name }]) =>
          h(
            "a",
            {
              href: `#/teams/${id}/${place}`,
              "aria-current": parts[place] === open ? "page" : undefined,
            },
            name,
          ),
        ),
      ),
      screen,
    ),
  };
}

async function settings(one) {
  const usage = await call("/api/usage", { team: one.id });
  const spent = `${money(usage.spent_inr)}${one.budget_inr === null ? "" : ` of ${money(one.budget_inr)}`}`;
  const save = async (data) => {
    await call(`/api/admin/teams/${one.id}`, {
      method: "PATCH",
      body: {
        ...(data.get("name") && { name: data.get("name") }),
        budget_inr: numberIn(data, "budget"),
        budget_tokens: numberIn(data, "tokens"),
        blocked_topics: data
          .get("topics")
          .split("\n")
          .filter((topic) => topic.trim()),
        cache_ttl_seconds: Math.round(Number(data.get("minutes")) * 60),
        cache_threshold: Number(data.get("threshold")),
      },
    });
    return h("p", { class: "mark good" }, "✓ Saved. It counts from the next request on.");
  };
  return {
    screen: h(
      "section",
      { class: "card" },
      h("p", {}, "This month: ", h("strong", {}, spent), ` and ${number(usage.tokens)} tokens`),
      form(
        [
          field(
            "Name",
            h("input", {
              name: "name",
              maxlength: 60,
              required: !one.is_test,
              value: one.name ?? "",
            }),
          ),
          budgetField(one.budget_inr),
          field(
            "Budget a month, in tokens",
            h("input", { name: "tokens", type: "number", min: 0, value: one.budget_tokens ?? "" }),
            "Empty means no limit, and 0 allows nothing.",
          ),
          field(
            "Blocked topics, one on each line",
            h("textarea", { name: "topics", rows: 4 }, one.blocked_topics.join("\n")),
            "A small model checks each request for them. This adds about 0.8 seconds.",
          ),
          field(
            "Serve a saved answer again for, in minutes",
            h("input", {
              ...{
                name: "minutes",
                type: "number",
                min: 0,
                max: 1440,
                step: "any",
                required: true,
              },
              value: one.cache_ttl_seconds / 60,
            }),
            "0 switches saved answers off.",
          ),
          field(
            "How similar a question must be to a saved one, from 0 to 1",
            h("input", {
              ...{ name: "threshold", type: "number", min: 0, max: 1, step: 0.01, required: true },
              value: one.cache_threshold,
            }),
            "With 0.80, none of our 348 trick questions got a wrong answer. With 0.70, one did.",
          ),
        ],
        "Save",
        save,
      ),
    ),
  };
}

async function keys(one) {
  const place = `/api/admin/teams/${one.id}/keys`;
  const list = h("div");
  const show = (all) =>
    list.replaceChildren(
      table(
        [{ name: "Key" }, { name: "Made" }, { name: "Requests a minute" }, { name: "" }],
        all.map((key) => [
          key.name ?? "First key",
          at.exact(key.created_at),
          limitForm(place, key),
          h(
            "button",
            { type: "button", class: "quiet", onclick: () => takeBack(key) },
            "Take back",
          ),
        ]),
        { empty: "This team has no key, so it can't send requests" },
      ),
    );
  const load = async () => show((await call(`/api/admin/teams/${one.id}`)).keys);
  const takeBack = async (key) => {
    const name = key.name ?? "First key";
    if (!confirm(`Take back "${name}"? Whatever uses it stops working at once.`)) return;
    await call(`${place}/${key.id}`, { method: "DELETE" });
    await load();
  };
  show(one.keys);
  return {
    screen: h(
      "div",
      {},
      h("section", { class: "card" }, list),
      h(
        "section",
        { class: "card" },
        h("h2", {}, "New key"),
        form(
          [
            field(
              "What is it for?",
              h("input", { name: "name", required: true, maxlength: 60 }),
              "Give each service its own, so that you can take back one without stopping the others.",
            ),
            perMinuteField(60),
          ],
          "Create the key",
          async (data) => {
            const body = { name: data.get("name"), rpm: numberIn(data, "rpm") };
            const { api_key: key } = await call(place, { method: "POST", body });
            await load();
            return newKeyBox(key);
          },
        ),
      ),
    ),
  };
}

/** Changes the limit of a key in its place in the table. */
function limitForm(place, key) {
  const input = h("input", {
    ...{ name: "rpm", type: "number", min: 0, value: key.rpm ?? "", placeholder: "No limit" },
    "aria-label": `Requests a minute for ${key.name ?? "the first key"}`,
  });
  const element = form([input], "Save", async (data) => {
    await call(`${place}/${key.id}`, { method: "PATCH", body: { rpm: numberIn(data, "rpm") } });
    return h("span", { class: "mark good" }, "✓ Saved");
  });
  element.classList.add("row");
  return element;
}

const policies = [
  ["cheapest", "Cheapest"],
  ["fastest", "Fastest"],
  ["best-quality", "Best quality"],
];

async function routes(one) {
  const { routes: all } = await call("/api/routes", { team: one.id });
  const save = (name, policy) =>
    call(`/api/routes/${encodeURIComponent(name)}`, {
      method: "PUT",
      body: { policy },
      team: one.id,
    });
  const choice = (value) =>
    h(
      "select",
      { name: "policy", "aria-label": "Prefers" },
      policies.map(([policy, text]) =>
        h("option", { value: policy, selected: policy === value }, text),
      ),
    );
  return {
    screen: h(
      "div",
      {},
      h(
        "section",
        { class: "card" },
        h(
          "p",
          { class: "note" },
          "Callers send the name of a route as the model. Any name that we don't know, such as auto, goes to default.",
        ),
        table(
          [{ name: "Route" }, { name: "Prefers" }],
          all.map(({ name, policy }) => {
            const element = form([choice(policy)], "Save", async (data) => {
              await save(name, data.get("policy"));
              return h("span", { class: "mark good" }, "✓ Saved");
            });
            element.classList.add("row");
            return [name, element];
          }),
        ),
      ),
      h(
        "section",
        { class: "card" },
        h("h2", {}, "New route"),
        form(
          [
            field(
              "Name",
              h("input", { name: "name", required: true, pattern: "[A-Za-z0-9_.\\-]{1,50}" }),
              "Letters, digits, dots, dashes and underscores, such as support-chat.",
            ),
            field("Prefers", choice("cheapest")),
          ],
          "Create the route",
          async (data) => {
            await save(data.get("name"), data.get("policy"));
            refresh();
          },
        ),
      ),
    ),
  };
}
