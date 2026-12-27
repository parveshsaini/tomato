# Tomato

An open source AI gateway and LLM proxy with an OpenAI-compatible API, and a refund agent that runs on it. It routes requests between LLM providers, falls back when one fails, and handles caching, guardrails, budgets, prompt versions, evals and tracing.

The platform is being built in small pull requests. Look in `apps/` and `packages/` to see what exists, because the layout below is the target.

## Commands

| Command | Use |
|---|---|
| `pnpm install` | Install everything, including the pinned Node version, and turn on the Git hook |
| `docker compose up --detach --wait` | Start Postgres and Redis, which the tests need |
| `pnpm dev` | Run every service on http://localhost:3000, with the fake LLM. `pnpm dev real` uses the real ones and costs money |
| `pnpm check` | Lint, types, secret scan and tests. CI runs the same command |
| `pnpm contract <url>` | Test any deployment from outside and print a score per area. `local` instead of a URL tests this repo, and `real` does so with paid models |
| `pnpm load <url>` | Keep 50 streams going and print what the gateway adds to each request |
| `pnpm score-cache` | Print how many wrong answers the cache would serve at each threshold. Free |
| `pnpm fix` | Correct formatting |
| `pnpm vitest run <path>` | Run one test file |

Run scripts through `pnpm`, not plain `node`, so they use the pinned Node version.

## Layout

```text
apps/       services that run separately: gateway, control-plane, trace-worker,
            eval-runner, embedder, refund-agent, mock-provider. The dashboard is in
            apps/control-plane/page: plain HTML, CSS and JavaScript, no build step
packages/   code shared by the apps: db, shared, guardrails
tests/      contract (calls any URL), cache (pairs of questions), load,
            repo (checks on the repo itself)
scripts/    dev and the local stack: every service in one process
docs/       public documentation, including the decision log
deploy/     production setup
```

- Packages are named `@tomato/<folder>`.
- An app never imports from another app. Shared code goes in `packages/`. Two exceptions: tests may use the fake LLM, and `scripts/` runs the apps together.
- `refund-agent` imports nothing from `packages/`. It is a customer of the gateway, so it knows only a URL and an API key.

## API contract

External tests depend on these exact shapes. Don't change them.

- `POST /v1/chat/completions`: OpenAI-compatible, with `stream: true` and tools. The key goes in `Authorization: Bearer`.
- Header `X-Tomato-Chaos: fail-provider=<name>`: treat that provider as failing for this request.
- `POST /api/eval/team` with optional `rpm`, `budget_inr` and `blocked_topics`: returns `{"api_key"}`.
- `GET /api/eval/providers`: returns `{"providers": [...]}`, the names the chaos header accepts.
- An unknown model name, such as `auto`, is routed by the team's policy. It is never a 404.

## Rules that are easy to break

- **Hot path:** a request never waits for a Postgres write. Traces and spend go through a Redis queue.
- **Zero is a value:** `budget_inr: 0` and `rpm: 0` mean nothing is allowed. Only `null` or missing means no limit.
- **Money** is stored in whole micro-rupees, never decimals.
- **Every call to a provider is paid for,** also one that breaks off. Set money aside before the first call, and settle the bill before the reply ends.
- **Personal data** is redacted before it reaches a provider, a log or a table. If redaction fails, the request stops.
- **Streams:** once the first content is sent, never switch provider. End with an error event instead.
- **Cache:** a wrong answer is worse than none, so when in doubt, or when something fails, it is a miss. After changing a rule or a model, run `pnpm score-cache` and write new pairs to trick it.
- **Prompts:** a saved version never changes. Its variables are filled in before personal data is removed, and a value is never searched for variables itself.
- **Refund agent:** the model proposes and the code decides. Whatever must happen, such as asking a human about a large refund, never depends on the model doing it.
- **Our own 429s** carry `x-should-retry: false`. Otherwise the OpenAI SDK retries them and hides the limit.
- **Settings:** a merge into `main` goes live by itself. A new environment variable must be on the server before that. See the `deploy` skill.
- **Circuit breaker:** an open breaker moves a provider to the end of the list. It never fails a request by itself.

## Code

- Node runs the TypeScript directly, so no enums, namespaces or parameter properties. Relative imports end in `.ts`.
- Validate everything from outside: requests, settings and provider replies.
- Never log an error that may quote a message, such as a JSON error. It could hold personal data.
- Keep logic apart from network and database code, so it can be tested without either.
- Write the smallest thing that works. No options or layers for needs that don't exist yet.

## Git

- Branches: `<type>/<short-topic>`, such as `feat/provider-fallback`.
- Commits and pull request titles follow [Conventional Commits](https://www.conventionalcommits.org): `feat`, `fix`, `refactor`, `perf`, `test`, `docs`, `ci` or `chore`, with an optional scope. Write `feat(gateway): stream tool calls`, not `Added streaming`.
- One topic per pull request. Never push to `main` directly.
- Never commit a key, even a fake one. Build fake keys at run time, as in `tests/repo/secrets.test.ts`.

## Documentation

- Add a line to [docs/decisions.md](docs/decisions.md) for any choice a reviewer might question.
- Update the README when a command or setup step changes. Keep it short: how a feature works belongs in [docs/guide.md](docs/guide.md), tests, load and deployment in [docs/development.md](docs/development.md), and the design in [ARCHITECTURE.md](ARCHITECTURE.md).

## Skills

Workflows in `.claude/skills/`. Agents that don't load skills can read them as plain files.

- `implement-change`: from a requirement to tested code
- `write-contract-test`: a test that works against any URL
- `add-provider`: connect another LLM provider, or change a model
- `load-test`: put it under load, and practise the failure of one part
- `deploy`: release, check and roll back the live site, or add a setting to it
- `open-pull-request`: from finished work to a pull request ready for review
