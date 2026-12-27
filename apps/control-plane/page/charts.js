// Charts over time, drawn as SVG. Colours come from app.css.
import { h } from "./html.js";

const svg = (name, attributes = {}, ...children) => {
  const element = document.createElementNS("http://www.w3.org/2000/svg", name);
  for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, value);
  element.append(...children.flat());
  return element;
};

const height = 190;
const edge = { top: 10, right: 12, bottom: 24, left: 60 };

/** Round numbers from 0 to at least the highest value, in up to five steps. */
function scaleFor(highest, whole) {
  if (highest <= 0) return [0, 1];
  const rough = Math.max(highest / 4, whole ? 1 : 0);
  const power = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 2.5, 5, 10]
    .map((one) => one * power)
    .find((one) => one >= rough && (!whole || Number.isInteger(one)));
  const count = Math.ceil(highest / step - 1e-9);
  return Array.from({ length: count + 1 }, (_, place) => place * step);
}

/**
 * Shows values over time, as stacked columns or as lines. Everything it shows can also be read in the
 * table below it.
 *
 * `points` are `{ at, values }`, with a value for each of the `series`. A line stops where a value is
 * null, because "nobody asked" isn't zero seconds. Labels stand only at every `labelEach`th point, such
 * as where a day begins.
 */
export function timeChart({
  title,
  note,
  points,
  series,
  kind,
  format,
  axis = format,
  whole = false,
  label,
  labelEach,
  long,
}) {
  const plot = h("div", { class: "plot" });
  const tooltip = h("div", { class: "tooltip", hidden: true });
  const highest = Math.max(
    0,
    ...points.map(({ values }) =>
      kind === "columns" ? values.reduce((sum, one) => sum + one, 0) : Math.max(0, ...values),
    ),
  );
  const ticks = scaleFor(highest, whole);

  function draw(width) {
    const inner = {
      width: width - edge.left - edge.right,
      height: height - edge.top - edge.bottom,
    };
    const band = inner.width / points.length;
    const x = (place) => edge.left + band * (place + 0.5);
    const y = (value) => edge.top + inner.height * (1 - value / ticks.at(-1));

    const cursor = svg("line", { class: "cursor", y1: edge.top, y2: edge.top + inner.height });
    const picture = svg(
      "svg",
      { ...{ width, height, viewBox: `0 0 ${width} ${height}` }, role: "img", tabindex: 0 },
      svg("title", {}, title),
      ticks.flatMap((tick) => [
        svg("line", {
          class: "grid",
          x1: edge.left,
          x2: width - edge.right,
          y1: y(tick),
          y2: y(tick),
        }),
        svg(
          "text",
          { class: "tick", x: edge.left - 8, y: y(tick) + 4, "text-anchor": "end" },
          axis(tick),
        ),
      ]),
      labelsAlong(width, x),
      cursor,
      kind === "columns" ? columns(band, x, y) : lines(x, y),
    );

    let current = -1;
    const show = (place) => {
      current = Math.min(Math.max(place, 0), points.length - 1);
      const { at, values } = points[current];
      cursor.setAttribute("x1", x(current));
      cursor.setAttribute("x2", x(current));
      picture.classList.add("reading");
      tooltip.replaceChildren(
        h("strong", {}, long(at)),
        ...series.map(({ name }, one) =>
          h(
            "span",
            {},
            h("i", { class: `key ${kind} s-${series[one].color}` }),
            h("b", {}, format(values[one])),
            ` ${name}`,
          ),
        ),
      );
      tooltip.hidden = false;
      const left = x(current) > width / 2;
      tooltip.style.left = left ? "auto" : `${x(current) + 12}px`;
      tooltip.style.right = left ? `${width - x(current) + 12}px` : "auto";
    };
    const hide = () => {
      picture.classList.remove("reading");
      tooltip.hidden = true;
      current = -1;
    };
    picture.addEventListener("pointermove", (event) => {
      const { left } = picture.getBoundingClientRect();
      show(Math.floor((event.clientX - left - edge.left) / band));
    });
    picture.addEventListener("pointerleave", hide);
    picture.addEventListener("blur", hide);
    picture.addEventListener("keydown", (event) => {
      const step = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
      if (!step) return;
      event.preventDefault();
      show(current < 0 ? points.length - 1 : current + step);
    });
    plot.replaceChildren(picture, tooltip);
  }

  /** As many labels as fit without touching. */
  function labelsAlong(width, x) {
    const fitting = Math.max(2, Math.floor((width - edge.left) / 70));
    const every = Math.ceil(points.length / fitting / labelEach) * labelEach;
    return points.flatMap(({ at }, place) =>
      place % every === 0
        ? [
            svg(
              "text",
              { class: "tick", x: x(place), y: height - 6, "text-anchor": "middle" },
              label(at),
            ),
          ]
        : [],
    );
  }

  function columns(band, x, y) {
    const width = Math.min(24, Math.max(2, band * 0.7));
    return points.flatMap(({ values }, place) => {
      let below = 0;
      const last = values.findLastIndex((value) => value > 0);
      return values.flatMap((value, one) => {
        if (value === 0) return [];
        const bottom = y(below) - (below > 0 ? 2 : 0);
        below += value;
        // Even one failed request among thousands must be seen.
        const top = Math.min(y(below), bottom - 2);
        const round = one === last ? Math.min(4, width / 2, bottom - top) : 0;
        const left = x(place) - width / 2;
        const path = `M${left} ${bottom}V${top + round}q0 ${-round} ${round} ${-round}h${width - 2 * round}q${round} 0 ${round} ${round}V${bottom}z`;
        return [svg("path", { class: `fill s-${series[one].color}`, d: path })];
      });
    });
  }

  function lines(x, y) {
    return series.flatMap(({ color }, one) => {
      const known = points.map(({ values }, place) => ({ value: values[one], place }));
      const path = known
        .flatMap(({ value, place }) => {
          if (value === null) return [];
          const before = known[place - 1];
          const move = !before || before.value === null ? "M" : "L";
          return [`${move}${x(place)} ${y(value)}`];
        })
        .join("");
      // Without neighbours there is no line to see.
      const dots = known.filter(({ value, place }) => {
        const alone =
          (known[place - 1]?.value ?? null) === null && (known[place + 1]?.value ?? null) === null;
        return value !== null && alone;
      });
      return [
        svg("path", { class: `line s-${color}`, d: path || "M0 0" }),
        ...dots.map(({ value, place }) =>
          svg("circle", { class: `dot s-${color}`, cx: x(place), cy: y(value), r: 4 }),
        ),
      ];
    });
  }

  new ResizeObserver(([entry]) => {
    if (entry.contentRect.width > 0) draw(entry.contentRect.width);
  }).observe(plot);

  return h(
    "figure",
    { class: "card" },
    h("figcaption", {}, h("h2", {}, title), note && h("p", { class: "note" }, note)),
    series.length > 1 &&
      h(
        "ul",
        { class: "legend" },
        series.map(({ name, color }) =>
          h("li", {}, h("i", { class: `key ${kind} s-${color}` }), name),
        ),
      ),
    plot,
    h(
      "details",
      {},
      h("summary", {}, "Show as a table"),
      h(
        "div",
        { class: "scroll short" },
        h(
          "table",
          {},
          h(
            "thead",
            {},
            h(
              "tr",
              {},
              h("th", { scope: "col" }, "From"),
              series.map(({ name }) => h("th", { scope: "col", class: "number" }, name)),
            ),
          ),
          h(
            "tbody",
            {},
            points.map(({ at, values }) =>
              h(
                "tr",
                {},
                h("td", {}, long(at)),
                values.map((value) => h("td", { class: "number" }, format(value))),
              ),
            ),
          ),
        ),
      ),
    ),
  );
}

/** One bar for each name, the longest first. `rows` are `{ name, value, href }`. */
export function rankedBars({ title, note, rows, format, empty }) {
  const longest = Math.max(...rows.map(({ value }) => value), 0);
  return h(
    "section",
    { class: "card" },
    h("h2", {}, title),
    note && h("p", { class: "note" }, note),
    rows.length === 0
      ? h("p", { class: "note" }, empty)
      : h(
          "ul",
          { class: "bars" },
          rows.map(({ name, value, href }) => {
            const bar = h("span", { class: "bar s-blue" });
            bar.style.width = `${longest > 0 ? (value / longest) * 100 : 0}%`;
            return h(
              "li",
              {},
              href ? h("a", { href }, name) : h("span", {}, name),
              h("span", { class: "track" }, bar),
              h("span", { class: "number" }, format(value)),
            );
          }),
        ),
  );
}
