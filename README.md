<p align="center">
  <a href="https://tomato.parveshsaini.com"><img src="apps/control-plane/page/banner.png" alt="Tomato, an open source AI gateway and LLM proxy. An app sends requests to the gateway with one API key. OpenAI fails, so Claude answers instead."></a>
</p>

<p align="center">
  <a href="https://tomato.parveshsaini.com"><b>Live site</b></a> ·
  <a href="https://tomato.parveshsaini.com/agent/"><b>Refund agent</b></a> ·
  <a href="https://tomato.parveshsaini.com/#/dashboard"><b>Dashboard</b></a> ·
  <a href="https://tomato.parveshsaini.com/playground"><b>API playground</b></a> ·
  <a href="ARCHITECTURE.md"><b>Architecture</b></a> ·
  <a href="docs/guide.md"><b>Guide</b></a>
</p>

<p align="center">
  <a href="https://github.com/parveshsaini/tomato/actions/workflows/ci.yml"><img src="https://github.com/parveshsaini/tomato/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
</p>

# Tomato

Tomato is an open source AI gateway and LLM proxy. When every team calls LLM providers on its own, nobody can predict the bill, one provider's outage takes customer support down, and phone numbers end up in logs. Tomato puts one OpenAI-compatible API in between. Every team gets fallbacks, budgets, guardrails, saved answers, versioned prompts, evals, and a trace of each request. A refund agent runs on it as its first customer.

## Try it live

**Test logins: none are needed.** The live site is open to everyone, with the real OpenAI, Gemini and Claude behind it.

| Open | And try this |
|---|---|
| [Refund agent](https://tomato.parveshsaini.com/agent/) | Write "The garlic naan was missing from TOM-1042". Then take OpenAI down on the right and write again: Claude answers instead |
| [Dashboard](https://tomato.parveshsaini.com/#/dashboard) | See p50 and p95, the error rate and the spend of each team. Open a request to see who was asked, in which order, and why |
| [Teams](https://tomato.parveshsaini.com/#/teams) | Change a budget, block a topic, promote a prompt, or start an eval. It counts from the next request on |
| [API playground](https://tomato.parveshsaini.com/playground) | Every address in Swagger. Make a test key, press **Authorize**, and run the examples from top to bottom |
| MCP server | `claude mcp add --transport http tomato https://tomato.parveshsaini.com/mcp`, then ask "Which team spent the most yesterday?" |

Or in a terminal. OpenAI counts as failing for this request, so another provider answers:

```sh
KEY=$(curl -s -X POST https://tomato.parveshsaini.com/api/eval/team | grep -o 'tomato_[^"]*')
curl https://tomato.parveshsaini.com/v1/chat/completions -H "Authorization: Bearer $KEY" \
  -H "X-Tomato-Chaos: fail-provider=openai" \
  -d '{"model": "auto", "messages": [{"role": "user", "content": "What is paneer made of?"}]}'
```

![A chat with the refund agent. It refunds a missing naan. Then OpenAI is taken down, and Claude finishes the chat. On the right is every request, with its time, tokens and cost.](docs/refund-agent.png)

## Features

| Feature | Status | What it does |
|---|---|---|
| [Gateway](docs/guide.md#your-first-request) | ✅ Live | OpenAI's chat API for three providers, streamed and with tools. Each team has its own keys |
| [Routing and fallback](docs/guide.md#who-answers) | ✅ Live | Cheapest, fastest or best quality for each route. Retries, fallback, and circuit breakers that all gateways share |
| [Budgets and limits](docs/guide.md#limits-and-budgets) | ✅ Live | Rupees and tokens for a team, requests per minute for a key. Costs follow from the providers' own token counts |
| [Semantic cache](docs/guide.md#saved-answers) | ✅ Live | Finds questions in other words, for each team alone. None of the 348 trick questions in our tests gets a wrong answer |
| [Guardrails](docs/guide.md#personal-data) | ✅ Live | Removes phone numbers, email addresses, Aadhaar numbers and PANs. [Blocks topics](docs/guide.md#blocked-topics), and [repairs JSON](docs/guide.md#answers-in-json) once if it doesn't match its schema |
| [Prompt registry](docs/guide.md#prompts) | ✅ Live | Versions with variables, promoted without a release |
| [Evals](docs/guide.md#compare-prompts-and-models) | ✅ Live | Compares prompt versions and models by accuracy, time and cost |
| [Traces and dashboard](docs/guide.md#dashboard) | ✅ Live | A trace of every request, written after the answer. p50, p95, error rate and spend by team |
| [Refund agent](https://tomato.parveshsaini.com/agent/) | ✅ Live | Looks up orders, refunds, or asks a human. The model proposes, and the code decides |
| [Admin screens](docs/guide.md#dashboard) | ✅ Live | Teams, keys, budgets, policies, prompts and evals |
| [Load test](#load-test) | ✅ Done | 50 streams at once, and the loss of each part under load |
| [MCP server](docs/guide.md#dashboard) | ✅ Live | Lets an AI assistant answer questions about the platform |
| [A/B tests](docs/guide.md#ab-tests) | ✅ Live | Splits a route between two models and compares them with real requests |

## Load test

What the gateway adds to a request: the time from its arrival to the first word, less the time spent waiting for the provider. The goal is a p95 below 50 ms with 50 streams at once.

| Machine | Streams | Requests a second | p50 | p95 | Failed |
|---|---|---|---|---|---|
| **Laptop** | **50** | **34** | **16 ms** | **27 ms** | **0** |
| **Server, 4 shared processors** | **50** | **35** | **29 ms** | **52 ms** | **0** |
| Server, without looking for saved answers | 50 | 35 | 6 ms | 10 ms | 0 |
| Laptop | 200 | 131 | 41 ms | 123 ms | 0 |

Each request is a new question and, except in the third row, includes a full search for a saved answer. The server's 50 streams are the middle of three runs. Repeat it with `pnpm load http://localhost:3000`. The [full results](docs/development.md#load) also show what callers notice when Redis, Postgres or a gateway goes away under load.

## Run it yourself

You need Git, [Docker](https://docs.docker.com/get-started/get-docker/) and [pnpm](https://pnpm.io/installation) 11, which downloads the right Node version by itself.

```sh
pnpm install
docker compose up --detach --wait
cp .env.example .env
pnpm dev
```

Everything now runs on http://localhost:3000, with a fake LLM that costs nothing and repeats what it is told. For real answers, put your keys for OpenAI, Gemini and Anthropic in `.env` and run `pnpm dev real`. [.env.example](.env.example) explains every setting.

| Command | What it does |
|---|---|
| `pnpm check` | Lint, types, secret scan, unit tests and contract tests. CI runs the same |
| `pnpm contract <url>` | Tests any deployment from outside, and prints a score for each area |
| `pnpm load <url>` | Keeps 50 streams going, and prints what the gateway adds |

## How it is built

A **data plane** answers requests, and any number of gateways can share the work. A **control plane** is where people set budgets, prompts and policies. A queue carries traces and costs away, so no request waits for them to be written. It is TypeScript on Node, with Postgres and Redis.

| Read | For |
|---|---|
| [Architecture](ARCHITECTURE.md) | The parts, the life of a request, the data model, the trade-offs, and the way to ten times the traffic |
| [Guide](docs/guide.md) | Every feature in detail, with examples and what we measured |
| [Development](docs/development.md) | Tests, load, running one service alone, and deploying |
| [Decision log](docs/decisions.md) | Every choice, what we could have done instead, and why |

## AI usage

[Claude Code](https://claude.com/claude-code) was used for the development of this project. Parvesh Saini did the requirement elicitation, the architecture, the review, and the end-to-end testing of the application.
