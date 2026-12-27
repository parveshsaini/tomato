import { call, copyButton, h, top } from "./html.js";

const questions = [
  "Which team spent the most yesterday?",
  "Which model is the slowest this week, and which one fails most?",
  "Why did requests fail today?",
  "Which teams will run out of budget before the month ends?",
];

/** How to connect an AI assistant, so that it can answer questions about all this. */
export async function assistant() {
  const { token } = await call("/api/admin/assistant");
  const header = token ? ` --header "Authorization: Bearer ${token}"` : "";
  const command = `claude mcp add --transport http tomato ${location.origin}/mcp${header}`;
  const others = token
    ? " and the header Authorization with this token. It can only read. A new admin password ends it."
    : ". It needs no token, and can only read.";
  return {
    screen: h(
      "div",
      {},
      top({ title: "MCP server", about: "Ask an AI assistant about your traffic and spend" }),
      h(
        "section",
        { class: "card" },
        h("p", {}, "Connect any assistant that supports MCP. For Claude Code, run:"),
        h("pre", { tabindex: 0 }, command),
        h("div", { class: "row spaced" }, copyButton(command)),
        h(
          "p",
          { class: "note" },
          `Any other assistant needs the address ${location.origin}/mcp${others}`,
        ),
      ),
      h(
        "section",
        { class: "card" },
        h("h2", {}, "Example questions"),
        h(
          "ul",
          { class: "examples" },
          questions.map((one) => h("li", {}, one)),
        ),
      ),
    ),
  };
}
