# Development

How to test Tomato, put it under load, work on one of its services, and run it on a server.

- [Run the checks](#run-the-checks)
- [Run the contract tests](#run-the-contract-tests)
- [Load](#load)
- [Run one service alone](#run-one-service-alone)
- [Deployment](#deployment)

## Run the checks

```sh
pnpm check
```

Docker runs Postgres on port 5440 and Redis on port 6390. Each test file that needs them uses its own database and queue there and deletes them afterwards, so your data is safe. The first run downloads the two models of the cache, about 120 MB.

`pnpm check` runs these six at the same time. CI runs the same command on every pull request.

| Command | Checks |
|---|---|
| `pnpm lint` | Formatting and common mistakes, such as a forgotten `await` |
| `pnpm types` | Types |
| `pnpm secrets` | No file contains a key or password |
| `pnpm test` | Unit tests, and tests against the real Postgres and Redis |
| `pnpm contract:fake` | The compatibility tests below, against the fake LLM alone |
| `pnpm contract:local` | The contract tests for what is built so far, against every service together |

`pnpm fix` corrects formatting for you.

`pnpm install` also turns on a Git hook that refuses any commit containing a key.

## Run the contract tests

These call a gateway from outside, as a client would, and print a score for each area. They work against any URL:

```sh
pnpm contract https://your-gateway.example.com
```

Add area names to run only those, such as `pnpm contract <url> routing limits`. The areas are the `*.contract.ts` files in [tests/contract](../tests/contract). A full run sends about 450 short chat requests and takes a little over a minute, because one test waits for a rate limit to clear.

| Instead of a URL | Tests |
|---|---|
| `local` | Every service in this repo, with the fake LLM and an empty database |
| `real` | The same with OpenAI, Gemini and Claude. Needs all three keys in `.env`, and costs a few cents |
| `openai` | OpenAI's own API, to check the compatibility tests themselves. Costs less than a cent |

Add `--model claude-haiku-5-5` to choose which model answers.

**How providers really behave:** some tests replay answers that each of them once gave, from [recordings](../apps/gateway/recordings). After changing a model or what we send, record them again with `pnpm --filter @tomato/gateway record`. That needs all three keys too, and costs less than a cent. To add another provider, follow [this guide](../.claude/skills/add-provider/SKILL.md).

## Load

```sh
pnpm load http://localhost:3000 --streams 50 --seconds 30
```

This keeps 50 streams going, each with about a second between its requests, as people do. It prints what the gateway adds to each one: the time from the request's arrival to the first word, less the time that we waited for the provider. It stops if real models answer, unless you add `--paid`.

With two gateways, every other service and the fake LLM on one machine:

| Machine | Streams | Requests a second | Added by the gateway, p50 | p95 | Failed |
|---|---|---|---|---|---|
| **Laptop** | **50** | **34** | **16 ms** | **27 ms** | **0** |
| Laptop | 100 | 64 | 17 ms | 34 ms | 0 |
| Laptop | 200 | 131 | 41 ms | 123 ms | 0 |
| Laptop | 400 | 226 | 138 ms | 342 ms | 0 |
| **Server** | **50** | **35** | **29 ms** | **52 ms** | **0** |
| Server | 100 | 67 | 56 ms | 116 ms | 0 |
| Server | 50, without looking for saved answers | 35 | 6 ms | 10 ms | 0 |

The server has four shared processors, and a copy of everything ran there beside the live site. Its 50 streams are the middle of three runs, in which p95 was 49, 52 and 56 ms. The laptop ran the callers as well.

Each request is a new question, so it includes a full search for a [saved answer](guide.md#saved-answers). On the server, that search is most of what the gateway adds. At about 130 requests a second on the laptop, one embedder is fully busy. From there on more questions are misses, and nothing fails.

**When a part of Tomato is away,** requests go on. We took each part away for five seconds, with 50 streams running:

| Away | Failed | What callers notice |
|---|---|---|
| Redis | 0 of 447 | Nothing. Limits aren't checked, except those of 0. If Redis hangs instead, each request takes half a second longer |
| Postgres | 0 of 434 | Nothing, for teams that sent a request in the last hour. Others get a 503, and so do requests with a [prompt](guide.md#prompts). If Postgres hangs instead, each request takes a second longer |
| Embedder | 0 of 443 | Nothing. A question in other words is a miss |
| Trace worker | 0 of 446 | Nothing. Traces wait in Redis and appear later |
| One of the two gateways, killed | 3 of 444 | The streams that it was just sending break off |

No cost was lost: afterwards, every answer that cost something was in the ledger. In a release, no stream breaks either, because the gateways restart one after the other. CI checks that with every pull request.

## Run one service alone

`pnpm dev` runs these together. To work on one, start it with `pnpm --filter @tomato/<name> start`. Set `PORT` to use another port.

| Name | Port | What it does |
|---|---|---|
| `gateway` | 4000 | Answers `/v1/chat/completions`. `/health` says whether it is running. Uses the real providers, unless `MOCK_PROVIDER_URL` is set. Then the fake LLM takes the place of all of them |
| `control-plane` | 4001 | The [dashboard](guide.md#dashboard), the MCP server, and the API for all that isn't a chat: teams, keys, routes, prompts, evals, traces and usage |
| `trace-worker` | none | Moves traces and costs from their queues in Redis to Postgres. While it is stopped, they wait |
| `eval-runner` | none | Asks the questions of [eval runs](guide.md#compare-prompts-and-models), as a customer of the gateway, which it finds at `TOMATO_URL`. After a restart it goes on where it was |
| `embedder` | 4020 | Compares questions for the cache, with two models on its own computer. The gateway finds it at `EMBEDDER_URL` |
| `mock-provider` | 4010 | The fake LLM. It speaks OpenAI's format, costs nothing, and repeats what it was sent |

**Test endpoints:** `/api/eval/team` and `/api/eval/providers` need no login, so they return a 404 unless `EVAL_HOOKS_ENABLED` is `true`. Every setting of a team is optional. Without one there is no limit, while `0` allows nothing.

**Failures on demand:** a marker in the message makes the fake LLM fail, such as `[mock 500]`, `[mock hang]` or `[mock drop-midway]`. [outcome.ts](../apps/mock-provider/src/outcome.ts) lists them all.

**Changing a table:** edit [schema.ts](../packages/db/src/schema.ts), run `pnpm --filter @tomato/db generate`, and commit the migration it writes. `pnpm --filter @tomato/db migrate` applies it, and so does `pnpm dev`.

## Deployment

Every merge into `main` goes live by itself:

1. CI runs the checks and builds two images: one for the embedder with its models, and one for every other service. It starts them with the server's own Compose file and Caddy settings, and runs the contract tests against them.
2. The server fetches the images, updates the database and restarts the services. The two gateways restart one after the other, and open streams get a minute to finish, so callers notice nothing.
3. The contract tests run against the live address. If one fails, the version before comes back.

The setup in this repository runs everything on one Ubuntu server, from [deploy/compose.yaml](../deploy/compose.yaml). Only Caddy can be reached from the internet. It provides HTTPS and passes `/v1/*` to the gateway and the rest to the control plane.

**Rolling back, checking and adding a setting:** see the [deploy guide](../.claude/skills/deploy/SKILL.md).

**Your own server:** point a hostname at a fresh Ubuntu server, and let in only ports 22, 80 and 443. Then run these with your own values:

```sh
ssh root@<server> 'cat > setup.sh && bash setup.sh <hostname>' < deploy/setup-server.sh
ssh root@<server> 'cd /srv/tomato && image=ghcr.io/parveshsaini/tomato/services:$(git rev-parse HEAD) &&
  docker build --target services --tag $image . && docker build --target embedder --tag $image-embedder . && deploy/start.sh'
```

The settings are in `/etc/tomato.env` on the server, with a password for the [dashboard](guide.md#dashboard). The refund agent is at `/agent`. Run `deploy/start.sh` again after changing them. A new server has the test endpoints off, and answers with the fake LLM. For real answers, put `OPENAI_API_KEY`, `GEMINI_API_KEY` and `ANTHROPIC_API_KEY` in the place of `MOCK_PROVIDER_URL`.
