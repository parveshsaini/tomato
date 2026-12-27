import { call, copyButton, h } from "./html.js";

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
      h("div", { class: "top" }, h("h1", {}, "Ask an AI assistant")),
      h(
        "section",
        { class: "card" },
        h(
          "p",
          {},
          "Connect an assistant that knows MCP, and ask it about these numbers. For Claude Code, run:",
        ),
        h("pre", { tabindex: 0 }, command),
        h("div", { class: "row spaced" }, copyButton(command)),
        h(
          "p",
          { class: "note" },
          `Any other one needs the address ${location.origin}/mcp${others}`,
        ),
      ),
      h(
        "section",
        { class: "card" },
        h("h2", {}, "Then ask, for example"),
        h(
          "ul",
          { class: "examples" },
          questions.map((one) => h("li", {}, one)),
        ),
      ),
    ),
  };
}
