import {
  at,
  badge,
  call,
  field,
  form,
  h,
  money,
  number,
  percent,
  refresh,
  select,
  table,
  time,
} from "./html.js";
import { modelOf } from "./icons.js";

const example = {
  request: {},
  variables: { customer_name: "Ravi" },
  cases: [
    {
      name: "greets",
      messages: [{ role: "user", content: "Hello" }],
      accept: [{ text: "Ravi" }],
    },
  ],
};

/** A team's runs, and forms to start one and to write the questions for it. */
export async function evals(team) {
  const own = { team: team.id };
  const [{ evals: runs }, { datasets }, { prompts }, { models }] = await Promise.all([
    call("/api/evals", own),
    call("/api/datasets", own),
    call("/api/prompts", own),
    call("/api/admin/stats?period=last-30-days"),
  ]);
  const ready = datasets.length > 0 && prompts.length > 0;
  return {
    screen: h(
      "div",
      {},
      h(
        "section",
        { class: "card" },
        h("h2", {}, "Runs"),
        table(
          [
            { name: "Started" },
            { name: "Questions" },
            { name: "Prompt" },
            { name: "Models" },
            { name: "State" },
          ],
          runs.map((one) => [
            h("a", { href: `#/teams/${team.id}/evals/${one.id}` }, at.dayAndClock(one.started_at)),
            `${one.dataset}, version ${one.dataset_version}`,
            `${one.prompt}, versions ${one.versions.join(", ")}`,
            one.models.join(", "),
            one.finished_at ? badge("good", "Finished") : badge("info", "Running"),
          ]),
          { empty: "No runs yet" },
        ),
      ),
      h(
        "section",
        { class: "card" },
        h("h2", {}, "Compare prompts and models"),
        ready
          ? await newRun(team, datasets, prompts, [...new Set(models.map(({ model }) => model))])
          : h(
              "p",
              { class: "note" },
              "Add a prompt, and questions with the answers you accept, to start a run.",
            ),
      ),
      h(
        "section",
        { class: "card" },
        h("h2", {}, "Questions"),
        table(
          [{ name: "Name" }, { name: "Newest" }, { name: "Questions", number: true }],
          datasets.map((one) => [one.name, `Version ${one.version}`, number(one.cases)]),
          { empty: "No questions yet" },
        ),
        h(
          "details",
          {},
          h("summary", {}, "Add questions"),
          form(
            [
              field(
                "Name. A name that exists gets a new version",
                h("input", { name: "name", required: true, pattern: "[A-Za-z0-9_.\\-]{1,50}" }),
              ),
              field(
                "Questions and the answers you accept, as JSON",
                h(
                  "textarea",
                  { name: "content", rows: 16, required: true, class: "code" },
                  JSON.stringify(example, null, 2),
                ),
              ),
            ],
            "Save",
            async (data) => {
              const body = JSON.parse(data.get("content"));
              const name = encodeURIComponent(data.get("name"));
              await call(`/api/datasets/${name}/versions`, { method: "POST", body, ...own });
              refresh();
            },
          ),
        ),
      ),
    ),
  };
}

async function newRun(team, datasets, prompts, models) {
  const versions = h("div");
  const showVersions = async (name) => {
    const { versions: all } = await call(`/api/prompts/${encodeURIComponent(name)}`, {
      team: team.id,
    });
    const boxes = all
      .slice(0, 10)
      .map(({ version }, place) =>
        h(
          "label",
          { class: "choice" },
          h("input", { type: "checkbox", name: "version", value: version, checked: place < 2 }),
          `Version ${version}`,
        ),
      );
    versions.replaceChildren(
      h("fieldset", {}, h("legend", {}, "Versions"), h("div", { class: "choices" }, boxes)),
    );
  };
  await showVersions(prompts[0].name);
  const prompt = select(
    "Prompt",
    prompts.map(({ name }) => [name, name]),
    prompts[0].name,
    showVersions,
  );
  prompt.querySelector("select").name = "prompt";
  const questions = datasets.map(({ name }) => h("option", { value: name }, name));

  return form(
    [
      field("Questions", h("select", { name: "dataset" }, questions)),
      prompt,
      versions,
      models.length > 0 &&
        h(
          "fieldset",
          {},
          h("legend", {}, "Models"),
          h(
            "div",
            { class: "choices" },
            models.map((model) =>
              h(
                "label",
                { class: "choice" },
                h("input", { type: "checkbox", name: "model", value: model }),
                model,
              ),
            ),
          ),
        ),
      field("Other models, separated by commas", h("input", { name: "others" })),
    ],
    "Start eval",
    async (data) => {
      const others = data
        .get("others")
        .split(",")
        .map((one) => one.trim());
      const { id } = await call("/api/evals", {
        method: "POST",
        team: team.id,
        body: {
          dataset: data.get("dataset"),
          prompt: data.get("prompt"),
          versions: data.getAll("version").map(Number),
          models: [...data.getAll("model"), ...others.filter(Boolean)],
        },
      });
      location.hash = `#/teams/${team.id}/evals/${id}`;
    },
  );
}

/** One run: what was right, how fast and for how much, and every answer. */
export async function evalRun(team, id) {
  const run = await call(`/api/evals/${encodeURIComponent(id)}`, { team: team.id });
  const all = run.cases * run.versions.length * run.models.length;
  // What went wrong is what people look for.
  const answers = run.answers.toSorted((a, b) => Number(a.passed ?? 0) - Number(b.passed ?? 0));
  const scores = run.results.map(({ accuracy }) => accuracy ?? 0);
  // If all are the same, there is no best one.
  const best = run.finished_at && Math.min(...scores) < Math.max(...scores) && Math.max(...scores);
  const timer = run.finished_at ? undefined : setTimeout(refresh, 3000);
  return {
    leave: () => clearTimeout(timer),
    screen: h(
      "div",
      {},
      h(
        "section",
        { class: "card" },
        h("h2", {}, `${run.prompt}, asked the questions in ${run.dataset}`),
        h(
          "p",
          { class: "note", role: "status" },
          run.finished_at
            ? `${number(all)} answers, finished on ${at.exact(run.finished_at)}`
            : `Running: ${number(run.answers.length)} of ${number(all)} answers`,
        ),
        table(
          [
            { name: "Version" },
            { name: "Model" },
            ...["Right", "Accuracy", "p50", "p95", "Cost", "No answer"].map((name) => ({
              ...{ name, number: true },
            })),
          ],
          run.results.map((one) => [
            `Version ${one.version}`,
            modelOf(one.model),
            `${one.passed} of ${one.judged}`,
            one.accuracy === best
              ? h("strong", {}, `${percent(one.accuracy)}, the best`)
              : percent(one.accuracy),
            time(one.p50_ms),
            time(one.p95_ms),
            money(one.cost_inr),
            number(one.errors),
          ]),
        ),
        h(
          "p",
          {},
          h(
            "a",
            { href: `#/teams/${team.id}/prompts/${encodeURIComponent(run.prompt)}` },
            "Make a version live",
          ),
        ),
      ),
      h(
        "section",
        { class: "card" },
        h("h2", {}, "Answers, wrong ones first"),
        table(
          [
            { name: "" },
            { name: "Question" },
            { name: "Version" },
            { name: "Model" },
            { name: "What the model did" },
          ],
          answers.map((one) => [
            markOf(one),
            one.request_id ? h("a", { href: `#/requests/${one.request_id}` }, one.case) : one.case,
            String(one.version),
            modelOf(one.model),
            h("span", { class: "said" }, one.output ?? one.error ?? "–"),
          ]),
        ),
      ),
    ),
  };
}

function markOf({ passed }) {
  if (passed === null) return badge("plain", "No answer");
  return passed ? badge("good", "Right") : badge("bad", "Wrong");
}
