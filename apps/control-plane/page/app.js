import { assistant } from "./assistant.js";
import { dashboard } from "./dashboard.js";
import { home } from "./home.js";
import { call, h, LoginNeeded, link } from "./html.js";
import { team, teams } from "./teams.js";
import { request, requests } from "./traces.js";

const main = document.querySelector("main");
const header = document.querySelector("header");

/** The screens, by the first part of their address. With more parts, it is about one thing. */
const screens = {
  home: { name: "Start", open: home },
  dashboard: { name: "Dashboard", open: (wanted) => dashboard(wanted) },
  requests: { name: "Requests", open: (wanted, id) => (id ? request(id) : requests(wanted)) },
  teams: { name: "Teams", open: (_wanted, id, ...rest) => (id ? team(id, ...rest) : teams()) },
  assistant: { name: "Assistant", open: assistant },
};

const otherPages = [
  ["/agent/", "Refund agent"],
  ["/playground", "API playground"],
];

const logout = document.querySelector("#logout");
/** Set by a login, because scripts can't see its cookie. Without a password, nobody logs in. */
const loggedIn = "logged-in";

let leave = () => {};
/** So that a slow screen never replaces the one that was opened after it. */
let newest = 0;

async function open() {
  const mine = ++newest;
  const [path, query] = location.hash.replace(/^#\//, "").split("?");
  const [name, ...rest] = path.split("/").map(decodeURIComponent);
  const screen = screens[name] ?? screens.home;
  main.classList.add("loading");
  let opened;
  try {
    opened = await screen.open(Object.fromEntries(new URLSearchParams(query)), ...rest);
  } catch (error) {
    opened = error instanceof LoginNeeded ? login() : failed(error);
  }
  if (mine !== newest) return opened.leave?.();
  leave();
  leave = opened.leave ?? (() => {});
  header.hidden = Boolean(opened.isLogin);
  logout.hidden = !localStorage.getItem(loggedIn);
  document.title = opened.isLogin ? "Tomato" : `${screen.name} · Tomato`;
  header
    .querySelector("nav")
    .replaceChildren(
      ...Object.entries(screens).map(([one, { name: text }]) =>
        h(
          "a",
          { href: link(one), "aria-current": screens[one] === screen ? "page" : undefined },
          text,
        ),
      ),
      ...otherPages.map(([href, text]) => h("a", { href }, text)),
    );
  main.classList.remove("loading");
  main.replaceChildren(opened.screen);
}

function failed(error) {
  return {
    screen: h(
      "div",
      { class: "card message" },
      h("h1", {}, "That didn't work"),
      h("p", {}, error.message),
      h("button", { type: "button", onclick: () => void open() }, "Try again"),
    ),
  };
}

function login() {
  const problem = h("p", { class: "problem", role: "alert" });
  const password = h("input", {
    type: "password",
    autocomplete: "current-password",
    required: true,
  });
  const form = h(
    "form",
    {
      class: "card login",
      onsubmit: async (event) => {
        event.preventDefault();
        problem.textContent = "";
        try {
          await call("/api/admin/login", { method: "POST", body: { password: password.value } });
          localStorage.setItem(loggedIn, "yes");
          await open();
        } catch (error) {
          problem.textContent = error.message;
          password.select();
        }
      },
    },
    h("h1", {}, "Tomato"),
    h("p", { class: "note" }, "The AI platform of Tomato's product teams"),
    h("label", { class: "field" }, h("span", {}, "Password"), password),
    problem,
    h("button", {}, "Log in"),
  );
  return { screen: form, isLogin: true };
}

logout.addEventListener("click", async () => {
  await call("/api/admin/logout", { method: "POST" });
  localStorage.removeItem(loggedIn);
  await open();
});
addEventListener("hashchange", () => void open());
void open();
