import { at, call, field, form, h, refresh, table } from "./html.js";

const place = (team, name) => `#/teams/${team.id}/prompts/${encodeURIComponent(name)}`;
const address = (name, rest) => `/api/prompts/${encodeURIComponent(name)}/${rest}`;

/** A team's prompts, and a form to write another. */
export async function prompts(team) {
  const { prompts: all } = await call("/api/prompts", { team: team.id });
  return {
    screen: h(
      "div",
      {},
      h(
        "section",
        { class: "card" },
        table(
          [{ name: "Prompt" }, { name: "Live" }, { name: "Newest" }],
          all.map((one) => [
            h("a", { href: place(team, one.name) }, one.name),
            one.live === null ? "None yet" : `Version ${one.live}`,
            `Version ${one.newest}`,
          ]),
          { empty: "This team keeps no prompts here yet" },
        ),
      ),
      h(
        "section",
        { class: "card" },
        h("h2", {}, "New prompt"),
        form(
          [
            field(
              "Name",
              h("input", { name: "name", required: true, pattern: "[A-Za-z0-9_.\\-]{1,50}" }),
              "Letters, digits, dots, dashes and underscores, such as support-chat.",
            ),
            textField(""),
          ],
          "Save as version 1",
          async (data) => {
            const name = data.get("name");
            await save(team, name, data);
            location.hash = place(team, name);
          },
        ),
      ),
    ),
  };
}

const textField = (text) =>
  field(
    "Text",
    h("textarea", { name: "text", rows: 10, required: true }, text),
    "Write a variable as {{customer_name}}. Its value comes with each request.",
  );

const save = (team, name, data) =>
  call(address(name, "versions"), {
    ...{ method: "POST", team: team.id, body: { text: data.get("text") } },
  });

/** Kept in this browser, so that nobody types it twice. */
const myName = "tomato-my-name";

/** One prompt: its versions, which one is live, and who changed that. */
export async function prompt(team, name) {
  const { live, versions, promotions } = await call(address(name, "").slice(0, -1), {
    team: team.id,
  });
  const problem = h("p", { class: "problem", role: "alert" });
  const by = h("input", { maxlength: 100, value: localStorage.getItem(myName) ?? "" });

  async function promote(version) {
    if (!by.value.trim()) {
      problem.textContent = "Say who you are first. It goes into the history below.";
      return by.focus();
    }
    localStorage.setItem(myName, by.value);
    try {
      await call(address(name, "promotions"), {
        ...{ method: "POST", team: team.id, body: { version, by: by.value } },
      });
      refresh();
    } catch (error) {
      problem.textContent = error.message;
    }
  }

  return {
    screen: h(
      "div",
      {},
      h(
        "section",
        { class: "card" },
        h(
          "div",
          { class: "top" },
          h("h2", {}, name),
          h("a", { href: `#/teams/${team.id}/evals` }, "Compare its versions"),
        ),
        h("div", { class: "form" }, field("Your name, for the history", by), problem),
        versions.map(({ version, text, variables, created_at: created }) =>
          h(
            "article",
            { class: "version" },
            h(
              "div",
              { class: "row" },
              h("h3", {}, `Version ${version}`),
              version === live
                ? h("span", { class: "mark good" }, "✓ Live")
                : h(
                    "button",
                    { type: "button", class: "quiet", onclick: () => promote(version) },
                    `Make version ${version} live`,
                  ),
              h("span", { class: "note" }, at.exact(created)),
            ),
            variables.length > 0 &&
              h("p", { class: "note" }, `Needs a value for ${variables.join(", ")}`),
            h("pre", { tabindex: 0 }, text),
          ),
        ),
      ),
      h(
        "section",
        { class: "card" },
        h("h2", {}, "New version"),
        h(
          "p",
          { class: "note" },
          "It isn't live until you say so. The versions above never change.",
        ),
        form(
          [textField(versions[0].text)],
          `Save as version ${versions[0].version + 1}`,
          async (data) => {
            await save(team, name, data);
            refresh();
          },
        ),
      ),
      h(
        "section",
        { class: "card" },
        h("h2", {}, "Who made what live"),
        table(
          [{ name: "When" }, { name: "Version" }, { name: "Who" }],
          promotions.map((one) => [at.exact(one.at), String(one.version), one.by]),
          { empty: "No version was ever live. Requests with this prompt get a 404" },
        ),
      ),
    ),
  };
}
