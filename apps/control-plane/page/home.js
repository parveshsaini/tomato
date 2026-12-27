import { call, h, link } from "./html.js";
import { newKeyBox } from "./teams.js";

const source = "https://github.com/parveshsaini/tomato";

const places = [
  [
    link("dashboard"),
    "Dashboard",
    "Requests, p50 and p95, errors, saved answers, and what each team spent",
  ],
  [
    "/agent/",
    "Refund agent",
    "Tell it what was wrong with an order. Take a provider down, and the chat goes on",
  ],
  [
    "/playground",
    "API playground",
    "Every address in Swagger, with examples that work from top to bottom",
  ],
  [link("teams"), "Teams", "Keys, budgets, blocked topics, routes, A/B tests, prompts and evals"],
  [
    link("assistant"),
    "Ask an AI assistant",
    "Connect Claude Code or another one over MCP: “Which team spent the most yesterday?”",
  ],
  [source, "Source code", "How it is built, what we measured, and why we chose what we chose"],
];

/** Where a visitor starts. */
export function home() {
  const key = h("div", { role: "status" });
  const button = h("button", { type: "button", onclick: () => void make() }, "Make a test key");
  const make = async () => {
    button.disabled = true;
    try {
      const { api_key } = await call("/api/eval/team", { method: "POST", body: {} });
      key.replaceChildren(newKeyBox(api_key));
    } catch {
      const instead = h("a", { href: link("teams") }, "Make a team instead");
      key.replaceChildren(h("p", {}, "This site gives out no test keys. ", instead, "."));
    } finally {
      button.disabled = false;
    }
  };
  return {
    screen: h(
      "div",
      {},
      h("h1", { class: "hidden" }, "Tomato, the AI platform for 40 product teams"),
      h("img", {
        class: "banner",
        src: "/page/banner.png",
        alt: "Your app sends requests to the gateway with one API key. OpenAI fails, so Claude answers instead.",
      }),
      h(
        "ul",
        { class: "places" },
        places.map(([href, name, about]) =>
          h("li", {}, h("a", { class: "card", href }, h("strong", {}, name), h("span", {}, about))),
        ),
      ),
      h(
        "section",
        { class: "card" },
        h("h2", {}, "Send your first request"),
        h(
          "p",
          { class: "note" },
          "One click makes a team with a key of its own. It works with every OpenAI library.",
        ),
        button,
        key,
      ),
    ),
  };
}
