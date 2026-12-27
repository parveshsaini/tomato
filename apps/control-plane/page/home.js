import { call, h, link } from "./html.js";
import { icon } from "./icons.js";
import { exampleOf, newKeyBox } from "./teams.js";

const places = [
  [
    link("dashboard"),
    "chart",
    "Dashboard",
    "Traffic, latency, errors, cache hits and spend by team",
  ],
  [link("teams"), "users", "Teams", "Keys, budgets, blocked topics, routes, prompts and evals"],
  ["/playground", "terminal", "API playground", "Every endpoint in Swagger, with working examples"],
  [link("assistant"), "plug", "MCP server", "Connect Claude Code and ask about these numbers"],
  ["/agent/", "bot", "Refund agent", "A demo app. Take OpenAI down, and Claude takes over"],
];

/** Where a visitor starts. */
export function home() {
  const key = h("div", { role: "status" }, h("pre", {}, exampleOf("YOUR_API_KEY")));
  const button = h("button", { type: "button", onclick: () => void make() }, "Create a test key");
  const make = async () => {
    button.disabled = true;
    try {
      const { api_key } = await call("/api/eval/team", { method: "POST", body: {} });
      key.replaceChildren(newKeyBox(api_key));
    } catch {
      const instead = h("a", { href: link("teams") }, "Create a team instead");
      key.replaceChildren(h("p", {}, "This site gives out no test keys. ", instead, "."));
    } finally {
      button.disabled = false;
    }
  };
  return {
    screen: h(
      "div",
      {},
      h("h1", { class: "hidden" }, "Tomato, the open source AI gateway and LLM proxy"),
      h("img", {
        class: "banner",
        src: "/page/banner.png",
        alt: "Your app sends requests to the gateway with one API key. OpenAI fails, so Claude answers instead.",
      }),
      h(
        "div",
        { class: "start" },
        h(
          "section",
          { class: "card" },
          h("h2", {}, "Send your first request"),
          h(
            "p",
            { class: "note" },
            "A test key comes with a team of its own. It works with every OpenAI library.",
          ),
          h(
            "dl",
            { class: "facts" },
            h("div", {}, h("dt", {}, "Base URL"), h("dd", {}, `${location.origin}/v1`)),
            h("div", {}, h("dt", {}, "Model"), h("dd", {}, "auto, a route, or a model by name")),
          ),
          key,
          button,
        ),
        h(
          "nav",
          { class: "card flush", "aria-label": "Where to go" },
          h(
            "ul",
            { class: "places" },
            places.map(([href, picture, name, about]) =>
              h(
                "li",
                {},
                h(
                  "a",
                  { href },
                  icon(picture),
                  h("strong", {}, name),
                  h("span", { class: "note" }, about),
                ),
              ),
            ),
          ),
        ),
      ),
    ),
  };
}
