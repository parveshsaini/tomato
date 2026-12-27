// Small helpers for all screens.

/**
 * Makes an element. Text always goes in as text and never as HTML, because names and answers come from
 * people we don't know.
 */
export function h(name, properties = {}, ...children) {
  const element = document.createElement(name);
  for (const [key, value] of Object.entries(properties)) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith("on")) element.addEventListener(key.slice(2), value);
    else if (key in element && typeof value !== "string") element[key] = value;
    else element.setAttribute(key, value === true ? "" : value);
  }
  // So that a caller can write `isTrue && h(...)`.
  element.append(...children.flat().filter((child) => (child ?? false) !== false));
  return element;
}

/** The same for a part of a picture. */
export function svg(name, attributes = {}, ...children) {
  const element = document.createElementNS("http://www.w3.org/2000/svg", name);
  for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, value);
  element.append(...children.flat());
  return element;
}

export class LoginNeeded extends Error {}

/** Calls our API, and throws what it says if it refuses. With a `team`, it acts for that team. */
export async function call(path, { method = "GET", body, team } = {}) {
  const response = await fetch(path, {
    method,
    headers: {
      ...(body && { "content-type": "application/json" }),
      ...(team && { "x-tomato-team": team }),
    },
    body: body && JSON.stringify(body),
  });
  const reply = await response.json().catch(() => undefined);
  if (response.ok) return reply;
  if (response.status === 401) throw new LoginNeeded(reply?.message);
  throw new Error(reply?.message ?? `Tomato answered with ${response.status}`);
}

const whole = new Intl.NumberFormat("en-IN");

export const number = (value) => (value === null ? "–" : whole.format(value));

/** Most requests cost less than a paisa, so small amounts keep two digits that aren't zero. */
export function money(rupees) {
  if (rupees === null) return "–";
  if (rupees === 0 || rupees >= 0.1) {
    const digits = rupees === 0 ? 0 : 2;
    return `₹${rupees.toLocaleString("en-IN", { minimumFractionDigits: digits, maximumFractionDigits: 2 })}`;
  }
  return `₹${rupees.toLocaleString("en-IN", { maximumSignificantDigits: 2, maximumFractionDigits: 6 })}`;
}

export function time(ms) {
  if (ms === null || ms === undefined) return "–";
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`;
}

export function percent(share) {
  if (share === null) return "–";
  if (share > 0 && share < 0.001) return "< 0.1%";
  return `${(share * 100).toFixed(share === 0 || share === 1 ? 0 : 1)}%`;
}

const india = (options) =>
  new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", ...options });
const clock = india({ hour: "numeric", minute: "2-digit" });
const dayAndClock = india({ day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
const exact = india({ dateStyle: "medium", timeStyle: "medium" });
const dayOnly = india({ day: "numeric", month: "short" });

export const at = {
  clock: (moment) => clock.format(new Date(moment)),
  dayAndClock: (moment) => dayAndClock.format(new Date(moment)),
  exact: (moment) => exact.format(new Date(moment)),
  day: (moment) => dayOnly.format(new Date(moment)),
};

/** What to call a team. Those of outside tests have no name. */
export function teamName(team) {
  if (!team?.id) return "Wrong key";
  return team.name ?? `${team.is_test ? "Test team" : "Team"} ${team.id.slice(0, 6)}`;
}

/** The head of a screen. `back` is the address and the name of the screen above it. */
export function top({ title, about, back }, ...beside) {
  return h(
    "div",
    { class: "top" },
    h(
      "div",
      {},
      back && h("a", { class: "back", href: back[0] }, back[1]),
      h("h1", {}, title),
      about && h("p", { class: "note" }, about),
    ),
    beside.length > 0 && h("div", { class: "filters" }, beside.flat()),
  );
}

/** What came of something, in words and with a colour. */
export const badge = (kind, text) => h("span", { class: `badge ${kind}` }, text);

/** A table with a heading for each column. Cells are texts or elements. */
export function table(columns, rows, { caption, empty = "Nothing here yet" } = {}) {
  if (rows.length === 0) return h("p", { class: "note" }, empty);
  const kind = (place) => (columns[place].number ? "number" : undefined);
  return h(
    "div",
    { class: "scroll" },
    h(
      "table",
      {},
      caption && h("caption", { class: "hidden" }, caption),
      h(
        "thead",
        {},
        h(
          "tr",
          {},
          columns.map(({ name }, place) => h("th", { scope: "col", class: kind(place) }, name)),
        ),
      ),
      h(
        "tbody",
        {},
        rows.map((cells) =>
          h(
            "tr",
            {},
            cells.map((cell, place) => h("td", { class: kind(place) }, cell)),
          ),
        ),
      ),
    ),
  );
}

/** A select that calls back with the chosen value. `choices` are pairs of value and text. */
export function select(label, choices, value, onChange) {
  const element = h(
    "select",
    { onchange: () => onChange(element.value) },
    choices.map(([one, text]) => h("option", { value: one, selected: one === value }, text)),
  );
  return h("label", { class: "field" }, h("span", {}, label), element);
}

let hints = 0;

/** An input with its name, and a hint if it needs one. The hint isn't part of the name. */
export function field(label, input, hint) {
  const below = hint && h("p", { class: "note", id: `hint-${++hints}` }, hint);
  if (below) input.setAttribute("aria-describedby", below.id);
  return h("div", {}, h("label", { class: "field" }, h("span", {}, label), input), below);
}

export function copyButton(text) {
  const button = h("button", { type: "button", class: "quiet" }, "Copy");
  button.addEventListener("click", async () => {
    await navigator.clipboard.writeText(text);
    button.textContent = "Copied";
  });
  return button;
}

/** What was typed as a number. Null if nothing was, which means that there is no limit. */
export const numberIn = (data, name) => (data.get(name) === "" ? null : Number(data.get(name)));

/** Loads the screen again, with what has changed. */
export const refresh = () => dispatchEvent(new Event("hashchange"));

/** A form that says what came of it. `send` gets what was typed, and returns what to say. */
export function form(fields, button, send) {
  const status = h("div", { role: "status" });
  const submit = h("button", {}, button);
  const element = h(
    "form",
    {
      class: "form",
      onsubmit: async (event) => {
        event.preventDefault();
        submit.disabled = true;
        status.replaceChildren();
        try {
          const said = await send(new FormData(element));
          if (said) status.replaceChildren(said);
        } catch (error) {
          if (error instanceof LoginNeeded) return refresh();
          status.replaceChildren(h("p", { class: "problem" }, error.message));
        } finally {
          submit.disabled = false;
        }
      },
    },
    fields,
    h("div", {}, submit),
    status,
  );
  return element;
}

/** The address of a screen, with what it should show. Empty values are left out. */
export function link(screen, wanted = {}) {
  const query = new URLSearchParams(Object.entries(wanted).filter(([, value]) => value));
  return `#/${screen}${query.size > 0 ? `?${query}` : ""}`;
}

export const periods = [
  ["last-hour", "Last hour"],
  ["today", "Today"],
  ["yesterday", "Yesterday"],
  ["last-7-days", "Last 7 days"],
  ["last-30-days", "Last 30 days"],
];

/** The choice of time and team, which is the same on several screens. */
export async function filters(screen, wanted) {
  const { teams } = await call("/api/admin/teams");
  const go = (change) => {
    location.hash = link(screen, { ...wanted, ...change });
  };
  const choices = [["", "All teams"], ...teams.map((team) => [team.id, teamName(team)])];
  choices.push(["test", "All test teams"]);
  if (wanted.team && !choices.some(([value]) => value === wanted.team)) {
    choices.push([wanted.team, teamName({ id: wanted.team, is_test: true })]);
  }
  return [
    select("Time", periods, wanted.period ?? "today", (period) => go({ period })),
    select("Team", choices, wanted.team ?? "", (team) => go({ team })),
  ];
}
