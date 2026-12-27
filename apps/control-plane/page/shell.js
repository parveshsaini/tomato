import { h, link } from "./html.js";
import { icon } from "./icons.js";

/** Everything in the menu: the address, the name and the icon. Ours begin with "/#/". */
const groups = [
  ["", [["home", "Home", "home"]]],
  [
    "Observability",
    [
      ["dashboard", "Dashboard", "chart"],
      ["requests", "Requests", "list"],
    ],
  ],
  ["Gateway", [["teams", "Teams", "users"]]],
  [
    "Developers",
    [
      ["/playground", "API playground", "terminal"],
      ["assistant", "MCP server", "plug"],
      ["https://github.com/parveshsaini/tomato", "Source code", "code"],
    ],
  ],
  ["Demo", [["/agent/", "Refund agent", "bot"]]],
];

// theme.js does the rest.
document
  .querySelector(".menu")
  .after(
    h(
      "button",
      { type: "button", class: "theme", id: "theme" },
      h("span", { class: "to-dark" }, icon("moon"), h("span", {}, "Dark mode")),
      h("span", { class: "to-light" }, icon("sun"), h("span", {}, "Light mode")),
    ),
  );

/** Fills the menu, and marks the place that is open. */
export function showMenu(current) {
  document.querySelector(".menu").replaceChildren(
    ...groups.map(([title, places]) =>
      h(
        "div",
        {},
        title && h("p", {}, title),
        places.map(([place, name, picture]) => {
          const isScreen = !place.includes("/");
          return h(
            "a",
            {
              href: isScreen ? `/${link(place)}` : place,
              "aria-current": place === current ? "page" : undefined,
            },
            icon(picture),
            name,
            !isScreen && place !== "/playground" && icon("out", "leaves"),
          );
        }),
      ),
    ),
  );
}
