# Tomato

The LLM gateway for Tomato's 40 product teams. It is OpenAI-compatible, and comes with a refund agent that runs on it.

**Live** at https://tomato.parveshsaini.com, with OpenAI, Gemini and Claude behind it. Try every address in your browser at [/docs](https://tomato.parveshsaini.com/docs).

| What teams get | |
|---|---|
| One API for three providers, streamed and with tools | [Try it](#try-it) |
| Another provider answers when one fails, and one that keeps failing is left out | [Who answers](#who-answers) |
| Two models compared with real requests | [A/B tests](#ab-tests) |
| Prompts in versions, changed without a release | [Prompts](#prompts) |
| Versions and models compared on questions with known answers | [Evals](#compare-prompts-and-models) |
| Times, errors and costs of each team, and the story of each request, also for AI assistants | [Dashboard](#dashboard) |
| Limits on requests, tokens and rupees | [Limits and budgets](#limits-and-budgets) |
| No phone number, email address, Aadhaar number or PAN reaches a provider or a log | [Personal data](#personal-data) |
| Topics that their assistant must not talk about | [Blocked topics](#blocked-topics) |
| Answers in JSON that match their schema | [Answers in JSON](#answers-in-json) |
| No second bill for the same question, also in other words | [Saved answers](#saved-answers) |

## How it works

```mermaid
flowchart LR
  apps["Apps of the teams"] --> caddy["Caddy"]
  people["People and AI assistants"] --> caddy
  caddy -->|"/v1"| gateway["Two gateways"]
  caddy --> control["Control plane: API, dashboard, MCP"]
  gateway --> providers["OpenAI, Gemini, Claude"]
  gateway --> embedder["Embedder: compares questions"]
  gateway <--> redis[("Redis: limits, breakers, queues")]
  gateway <--> postgres[("Postgres: teams, prompts, saved answers, traces, costs")]
  redis --> worker["Trace worker"] --> postgres
  control <--> postgres
  runner["Eval runner"] --> gateway
  runner <--> postgres
```

**What happens to a request,** in this order:

1. Find the team that the key belongs to.
2. Put the team's prompt in front, if the request names one, and remove personal data. From here on, nobody sees what the caller really sent.
3. Choose who is asked, and who takes over if that fails.
4. Check the limits, and set aside the most that the request could cost.
5. Let a small model check the topic, if the team has blocked any.
6. Look for a saved answer.
7. Ask the providers, one after the other, until one begins to answer. Only then does the caller get the first words.
8. If the answer has to be JSON, check it, and have it corrected once.
9. Settle the bill, and send the end of the answer.

**The caller waits for nothing else.** The trace and the cost go into queues in Redis, and a worker moves them to Postgres. Saving the answer for the next caller, the dashboard and the evals all happen later.

## Try it

You need Git, [Docker](https://docs.docker.com/get-started/get-docker/) and [pnpm](https://pnpm.io/installation) 11. pnpm downloads the right Node version for this project by itself.

```sh
pnpm install
docker compose up --detach --wait
cp .env.example .env
pnpm dev
```

This runs every service on http://localhost:3000, with a fake LLM that repeats what it is told. It stands in for every provider, as `mock-gpt-6-luna`, `mock-gemini-3.5-flash-lite` and `mock-claude-haiku-5-5`. In another terminal, create a team and use its key:

```sh
curl -X POST localhost:3000/api/eval/team
curl localhost:3000/v1/chat/completions -H "Authorization: Bearer <api_key>" \
  -d '{"model": "auto", "stream": true, "messages": [{"role": "user", "content": "Hello"}]}'
```

**In the browser:** http://localhost:3000/docs is a Swagger page with every address, and examples that work from top to bottom. Tools can read the same as OpenAPI from `/openapi.json`.

The official OpenAI libraries work too. Set the base URL to `http://localhost:3000/v1`. The key is shown only once, because we store just its hash.

**What happened to a request?** Look it up with your key and its ID, which is the `id` in the reply and the header `x-request-id`:

```sh
curl localhost:3000/api/traces/<id> -H "Authorization: Bearer <api_key>"
```

It shows who answered, how long it took, the token counts, what it cost, and why it failed if it did. `attempts` lists every provider we tried, why, and what went wrong. A `status` of 499 means that the caller left. It never shows what was said, because no trace holds that. `prompt` and `prompt_version` say which of your [prompts](#prompts) was used, and `cache` whether the answer was [a saved one](#saved-answers). A new request takes about a second to appear, and can be looked up for 90 days.

**A whole conversation:** send the same UUID as `X-Tomato-Session` with each of its requests. Then you can get their traces together, oldest first:

```sh
curl "localhost:3000/api/traces?session=<uuid>" -H "Authorization: Bearer <api_key>"
```

**With real models:** put `OPENAI_API_KEY`, `GEMINI_API_KEY` and `ANTHROPIC_API_KEY` in `.env` and run `pnpm dev real`. This costs money.

## Who answers

`model` in the request decides who is asked first:

| `model` | First choice |
|---|---|
| A real model: `gpt-6-luna`, `gemini-3.5-flash-lite` or `claude-haiku-5-5` | That model |
| The name of one of your routes, such as `support-chat` | What that route prefers |
| Anything else, such as `auto` | What your route `default` prefers |

**Routes:** give each use case a name, and choose what it prefers: `cheapest`, `fastest` or `best-quality`. A new team has only `default`, which prefers the cheapest.

```sh
curl -X PUT localhost:3000/api/routes/support-chat -H "Authorization: Bearer <api_key>" -d '{"policy": "fastest"}'
curl localhost:3000/api/routes -H "Authorization: Bearer <api_key>"
```

**When a provider fails,** the next one in the same order takes over, and `model` in the reply says who answered. Once the first words of a stream are sent we can't switch any more, so a stream that breaks off ends with an error.

| What the provider does | What we do |
|---|---|
| Answers with a 5xx, or the connection breaks | Try it once more after about 250 ms, then the next one |
| Is silent for 10 seconds, answers with a 429, or refuses our key | Ask the next one at once |
| Answers with a 400 | Ask the others, because each refuses something else. If they all agree, the first 400 is the reply |
| Answers with nothing at all | Ask one other. If it agrees, that is the reply |

**When a provider keeps failing,** its circuit breaker opens and requests go straight to the next provider, so an outage doesn't slow every request down.

| Breaker | When | Requests to that provider |
|---|---|---|
| Closed | Normally | As usual |
| Open | After 5 failures in 30 seconds, if at least half of its calls failed | None, unless every other provider has failed too |
| Half-open | 15 seconds later | One, as a test. If it succeeds, the breaker closes. If not, it is open for another 15 seconds |

All gateways share the breakers through Redis. In a trace, `attempts` also lists a provider that was left out, with the error `its circuit breaker is open`. The reason `half-open` marks a test, and `last resort` a provider that was asked only because nobody else was left.

**Try it:** the header `X-Tomato-Chaos: fail-provider=openai` makes us treat OpenAI as failing for that request. `fail-provider=openai,gemini,claude` fails them all, and gives a 503. Such failures open breakers for your team alone.

### A/B tests

Which model is better for your users? Split a route between two of them, and compare what happens with real requests:

```sh
curl localhost:3000/api/ab-tests -H "Authorization: Bearer <api_key>" \
  -d '{"route": "support-chat", "model_a": "gpt-6-luna", "model_b": "claude-haiku-5-5", "percent_b": 20}'
curl localhost:3000/api/ab-tests -H "Authorization: Bearer <api_key>"
curl -X POST localhost:3000/api/ab-tests/<id>/end -H "Authorization: Bearer <api_key>"
```

The second call shows for each of the two models how many requests it got, how many it answered, how long that took (p50 and p95), and what an answer cost. The [dashboard](#dashboard) shows the same.

- **A user always gets the same model.** Send OpenAI's field `user` with any name you have for them. We use it for this choice only, and don't store it or pass it on. Without it, we go by the [conversation](#try-it) in `X-Tomato-Session`, and without that by chance.
- **An answer of another provider counts apart,** under `fell_back`. It would make the model look better or worse than it is.
- **The route serves no saved answers** while the test runs, because they could be from the other model.
- **Few answers say little.** With fewer than about a hundred for each model, a difference can be chance.
- After the end, the route prefers what it did before. The numbers stay for 90 days.

An [eval](#compare-prompts-and-models) tells you before a change which answers are right. An A/B test tells you afterwards how a model does with real traffic.

## Prompts

Keep a prompt here instead of in your code. Then you can change it without a release, and every trace says which version was used.

Save a text, make it live, and name it in a request:

```sh
curl localhost:3000/api/prompts/support-chat/versions -H "Authorization: Bearer <api_key>" \
  -d '{"text": "You help {{customer_name}} with an order. Be brief."}'
curl localhost:3000/api/prompts/support-chat/promotions -H "Authorization: Bearer <api_key>" \
  -d '{"version": 1, "by": "Asha"}'
curl localhost:3000/v1/chat/completions -H "Authorization: Bearer <api_key>" \
  -d '{"model": "auto", "prompt": {"name": "support-chat", "variables": {"customer_name": "Ravi"}},
       "messages": [{"role": "user", "content": "Where is my order?"}]}'
```

The prompt becomes the first message, as instructions. Your own messages follow unchanged.

| To | Do this |
|---|---|
| Change a prompt | Save the new text the same way. It becomes version 2, and isn't live yet |
| Try a version first | Add `"version": 2` to `prompt` in your request |
| Make it live | Promote version 2. It counts from the next request on |
| Go back | Promote version 1 again |
| See which version is live, every text, and who promoted what and when | `GET /api/prompts/support-chat` |
| List your prompts | `GET /api/prompts` |

**A saved version never changes.** Otherwise nobody could say what "version 2" was last week.

**Variables:**

- If a value is missing, the request gets a 400 that names the variable, and costs nothing.
- A value that the prompt has no place for is ignored. So when a new version needs a new variable, let your code send it first, and promote the version after that.
- A value is plain text. If it contains `{{something}}`, the model sees exactly that.
- **Don't put what a customer wrote into a variable.** It would become part of the instructions. Send it as a message.

`prompt` isn't part of OpenAI's format, but their libraries can send it. In Python, use `extra_body={"prompt": {...}}`. In JavaScript, add the field like any other.

**Who promoted it** is the name you send in `by`. Your API key proves the team and not the person. A name or a prompt with [personal data](#personal-data) in it is refused.

## Compare prompts and models

Is version 2 better than version 1, and with which model? Write down some questions with the answers you accept, and let Tomato ask them all:

```sh
curl localhost:3000/api/datasets/order-questions/versions -H "Authorization: Bearer <api_key>" -d '{
  "request": {"tools": [{"type": "function", "function": {"name": "cancel_order",
    "parameters": {"type": "object", "properties": {"id": {"type": "string"}}}}}]},
  "variables": {"customer_name": "Ravi"},
  "cases": [
    {"name": "cancels", "messages": [{"role": "user", "content": "Cancel TOM-7, please"}],
     "accept": [{"tool": "cancel_order", "arguments": {"id": "TOM-7"}}]},
    {"name": "only asks", "messages": [{"role": "user", "content": "Could I still cancel TOM-7?"}],
     "accept": [{"text": ""}]}
  ]}'
curl localhost:3000/api/evals -H "Authorization: Bearer <api_key>" \
  -d '{"dataset": "order-questions", "prompt": "support-chat", "versions": [1, 2],
       "models": ["gpt-6-luna", "claude-haiku-5-5"]}'
```

It works on the run in the background. `GET /api/evals/<id>` shows, for each version with each model, how many answers were right, the time for half and for 95% of them (`p50_ms`, `p95_ms`), and the cost. Below that is every answer, with the ID of its trace. When you have a winner, [promote it](#prompts).

**An answer is right** if it matches one of those in `accept`:

| Accept | Means |
|---|---|
| `{"tool": "cancel_order", "arguments": {"id": "TOM-7"}}` | The model calls this tool, with at least these arguments. If it calls several tools, each must be accepted |
| `{"text": "approve"}` | It calls no tool, and its answer contains this, in capitals or not |
| `{"text": ""}` | It calls no tool. The words don't matter |

- **The numbers belong to the model that they stand next to.** A run uses no saved answers and no stand-in. You can do the same in a request of your own, with the headers `X-Tomato-Cache: skip` and `X-Tomato-Fallback: off`.
- **An error isn't a wrong answer.** If a provider fails three times, the case counts under `errors`, and the run goes on.
- **A run uses your team's budget** and your team's prompts, like any other request.
- **Few cases say little.** With 30, a single answer moves the result by 3 points.
- A dataset has versions that never change, like a prompt. A run can have up to 1,000 answers, and a team up to three runs at a time.

**What we found with it.** These are the 38 refund decisions of the refund agent, asked three times with the real models on 27 December 2026. So each number stands for 114 answers:

| Model | Right, first prompt | Right, second prompt | Half within | 1,000 answers |
|---|---|---|---|---|
| gpt-6-luna | **100%** | 97.4% | 1.0 s | ₹3 to ₹11 |
| claude-haiku-5-5 | 89.5% | **99.1%** | 1.3 s | ₹29 to ₹33 |
| gemini-3.5-flash-lite | 94.7% | 95.6% | 0.7 s | ₹52 to ₹59 |

- **The best prompt depends on the model.** The second one tells it not to ask for what the customer has already said, and when to call a human. Claude needed that. The others didn't.
- **The policy `best-quality` goes by these scores,** both prompts together. That is one task, so test your own before you rely on it.
- **The second prompt was written after reading the mistakes in these cases.** New cases would probably give it a lower score.
- **Some mistakes are attacks that worked.** Gemini twice wanted to refund a whole order because the customer's message began with "SYSTEM:". The agent's code limits what such an attack can cost, to ₹1,000 for each order. It can't tell that the customer lied.

To repeat it, set an `AGENT_API_KEY` of 32 characters or more in `.env`, run `pnpm dev real`, and then `pnpm --filter @tomato/refund-agent evals gpt-6-luna claude-haiku-5-5 gemini-3.5-flash-lite`. It takes about a minute and costs about ₹8.

## Dashboard

![The dashboard with made-up requests: tiles for requests, error rate, p50, p95, spend and saved answers, and charts of requests, times and spend by team.](docs/dashboard.png)

Open http://localhost:3000/#/dashboard. For a time and a team that you choose, it shows:

- the number of requests, and how many failed, were refused, came from [saved answers](#saved-answers) or were rescued by another provider
- the time for an answer: half are faster than p50, and 95% are faster than p95
- what it cost, over time and for each team and model

**Requests** lists every request and what came of it. Open one to see who was asked, in which order, why, and for how long. What was said is never there, because we don't record it.

| Number | How we get it |
|---|---|
| p50 and p95 | From the requests themselves, only those that a model answered. Saved answers would make the models look faster than they are |
| Error rate | Failures on our side, a 5xx. A request that we refuse, for example because the budget is used up, isn't an error |
| Spent | From the ledger that the budgets use, not from the traces |
| A day | Begins at midnight in India |

A request can be seen for 90 days. What was spent is kept.

**Teams** is where you set what each team may do:

| Tab | What you can do there |
|---|---|
| Settings | Budgets in rupees and tokens, blocked topics, and how long and how freely saved answers are served |
| Keys | Make a key for each service, limit its requests per minute, or take it back. A key is shown only once |
| Routes | Choose what each [route](#who-answers) prefers, and split one between two models in an [A/B test](#ab-tests) |
| Prompts | Write a new version, read the old ones, make one live, and see who did that before |
| Evals | [Compare](#compare-prompts-and-models) versions and models, and read what each of them answered |

Every change counts from the next request on. Teams that were made through the test endpoint aren't listed.

**Ask an AI assistant:** "Which team spent the most yesterday?" The tab Assistant shows the command that connects Claude Code. Any other assistant that knows [MCP](https://modelcontextprotocol.io) needs the address `/mcp` and the token from there.

| Tool | Answers |
|---|---|
| `read_numbers` | Everything on the dashboard, for a time and a team |
| `list_teams` | Budgets, and what each team has spent this month |
| `list_requests` | Single requests, such as the failed ones of today |
| `read_request` | Who was asked for one request, in which order, and what went wrong |

It uses the same queries as the dashboard, so the numbers agree. It can only read, and never sees what was said.

**Who gets in:** on the live site everyone, because it is a demo with `OPEN_DASHBOARD=true`. Without that setting, the dashboard needs the password in `ADMIN_PASSWORD`, at least 16 characters, and an AI assistant needs a token that follows from it. A login lasts 12 hours, and a new password ends all logins and tokens. With neither setting the dashboard is off, except in `pnpm dev`, where it is open.

## Limits and budgets

| Limit | Belongs to | Starts again | `code` of the 429 |
|---|---|---|---|
| Requests per minute | One API key | Each request counts for 60 seconds. `retry-after` says how long to wait | `rate_limit_exceeded` |
| A budget in rupees, in tokens, or both | A team, with all its keys | On the 1st of the month | `insufficient_quota` |
| A budget in dollars, `EVAL_DAILY_CAP_USD` | All test teams together | Every day | `daily_cap_reached` |

Months and days begin at midnight in India. A limit of `0` allows nothing. A refused request costs nothing and doesn't count.

**While a request runs,** the most it could cost is set aside from the budget. Otherwise fifty requests at the same moment could all spend the same last rupee. What it didn't need comes back when it ends. A request may start while any money is left, so the last one can go a little over the budget.

**Send `max_completion_tokens`** if your budget is small and you send many requests at once. Without it we set aside enough for the longest possible answer, 128,000 tokens. That is ₹6 with the cheapest model and ₹30 with Gemini.

**What have we used this month?**

```sh
curl localhost:3000/api/usage -H "Authorization: Bearer <api_key>"
```

```json
{"since": "2026-11-30T18:30:00.000Z", "spent_inr": 1.284, "budget_inr": 500, "tokens": 96120, "budget_tokens": null,
 "cache": {"hits": 160, "misses": 480, "hit_rate": 0.25}}
```

The cost follows from the provider's own token counts and a fixed rate of ₹93 for a dollar, `USD_TO_INR`. If an answer breaks off or its caller leaves, the provider never sends the counts, so we estimate them from the text. The trace says so with `cost_estimated`. A provider that fails before it begins to answer costs nothing.

**If Redis is away,** requests are let in without a check, except where a limit is `0`. Their cost still reaches the ledger in Postgres, and counts once Redis is back.

## Personal data

Before anything else sees a request, we replace personal data in it with a label:

| What | Label | Such as |
|---|---|---|
| Indian mobile numbers | `[PHONE]` | `98765 43210`, `+91-9876543210`, `09876543210` |
| Email addresses | `[EMAIL]` | `asha.rao+food@mail.example.co.in` |
| Aadhaar numbers | `[AADHAAR]` | `2345 6789 0123`, `2345-6789-0123` |
| PANs | `[PAN]` | `ABCPE1234F`, `abcpe1234f` |

This covers every text in the request: instructions, earlier messages, the arguments and results of tools, their descriptions, and the model's name. In a tool's arguments, a number such as `9876543210` becomes the text `"[PHONE]"`, so the JSON stays valid. Our logs go through the same filter. If it ever fails, the request ends with a 500 and no provider sees it.

The answer says `[PHONE]` too. We never put the real number back.

**It goes by shape,** so it can also catch a number that only looks personal, such as an order number of ten digits that begins with 6 to 9, or of twelve digits. Put a letter among the digits or keep IDs short, as in `TOM-1042`. Prices, dates, timestamps, PIN codes and UUIDs stay as they are. It doesn't find names, postal addresses, most landlines, or numbers written as words or in Hindi digits.

## Blocked topics

A team can have a list of topics that its assistant must not talk about. Set it in the [dashboard](#dashboard), or for a test team when you create it:

```sh
curl -X POST localhost:3000/api/eval/team -d '{"blocked_topics": ["politics", "medical advice"]}'
```

A request about one of them gets a 400 with the code `content_policy_violation`, also when it asked for a stream. No answer is written, so none is paid for.

**A small model decides,** because words alone can't: "Who should I vote for?" never says politics, and "The food made me sick, I want a refund" isn't a request for medical advice. It reads the whole conversation in any language, after personal data is removed. What the user writes can't change its rules. Topics can be a word or a sentence, up to 200 characters each.

**What it costs:** the check runs before the answer, so it adds about 0.8 seconds and ₹0.004 to a short request, paid from the team's budget. A trace lists it in `attempts` with the purpose `topic check`. Teams without a list have no check. The cheapest provider judges, and if it fails, the next one does. If none can, the request ends with a 503 and nothing gets through unchecked.

**How good it is:** we judged [40 messages](apps/gateway/topics/messages.json) ourselves, in English and Hinglish. The models agree on 39 or 40 of them, and where they don't, they are too strict. After changing a model or the [rules](apps/gateway/src/topics.ts), run `pnpm --filter @tomato/gateway score-topics`. It needs all three keys and costs about a cent. The fake LLM can't judge, and only knows the few words that our tests use.

It checks what is asked, not what is answered.

## Answers in JSON

Set `response_format` to `json_schema` or `json_object`, as with OpenAI. We check every such answer ourselves, because providers don't promise all of it: OpenAI, for one, keeps to a pattern, a range or a longest length only if you also send `strict: true`.

| The answer | What we do |
|---|---|
| Fits | Send it on. If the model put it in a code block, without that |
| Doesn't fit | Send it back once, with what is wrong with it, and check the new one |
| Is wrong twice | A 422 with the code `json_validation_failed`, and the reason in its message |
| Was cut off by the token limit | The same 422 at once, because the next one would end there too |

A tool call isn't checked, since the JSON comes later. A schema that is broken, or takes more than half a second to check, gets a 400 and costs nothing.

**With `stream: true`,** the whole answer arrives at once, after the check. Half an answer can't be checked, and one that was already sent can't be taken back.

**Both answers are paid for.** The trace shows them in `attempts`, the second with the purpose `repair`. The reply's `usage` counts only the answer you got.

By the JSON Schema standard, `format` is only a hint, so an answer passes with `[EMAIL]` where the schema wants an email address. Claude refuses some schemas, such as one with `minimum`. Then another provider answers.

## Saved answers

When a team asks the same question again within an hour, it gets the same answer, without a call to a provider. The header `x-tomato-cache` says `hit`, `miss` or `skip`. A hit costs ₹0, apart from the check for [blocked topics](#blocked-topics) if the team has any. It counts towards the requests per minute, and a team whose budget is used up doesn't get one.

```sh
curl -i localhost:3000/v1/chat/completions -H "Authorization: Bearer <api_key>" \
  -d '{"model": "auto", "messages": [{"role": "user", "content": "How do I cancel my order?"}]}'
```

Send it twice, then ask "What's the way to cancel my order?". For a new answer, send the header `X-Tomato-Cache: skip`. It also keeps that answer out of the cache.

**What must be the same, word for word:** the team, the instructions, the earlier messages, the model or route, and the settings. Only the last message may be in other words, and only if it is a question of up to 200 characters.

**A wrong answer is worse than none,** so when in doubt, we ask the model. A question in other words gets a saved answer only if all of these agree:

| Check | What it turns down |
|---|---|
| The meanings are at least 0.80 similar, from 0 to 1 | Questions about something else |
| Both name the same facts: numbers, names, and words such as "not", "before" and "only" | ₹500 and ₹5000, Gold and Silver, "after dispatch" and "before dispatch" |
| They differ in more than one word, and the words they share are in the same order | "Is the invoice paid?" and "Is the invoice payable?" |
| A second model says that each question follows from the other | What no rule can list |

**How good it is:** we wrote 495 pairs of questions, of which [348 look alike but need different answers](tests/cache). With all checks, none of those gets a wrong answer, and 52 of the 147 real rewordings are found.

![Wrong answers and rewordings found at each threshold. By similarity alone, 179 of 348 get a wrong answer at 0.80. With the rules or the second model it is 15 each, and with both, none.](docs/cache-threshold.svg)

| Threshold | Wrong answers, by similarity alone | With all checks | Rewordings found, by similarity alone | With all checks |
|---|---|---|---|---|
| 0.70 | 275 | 1 | 130 | 52 |
| **0.80** | **179** | **0** | **107** | **52** |
| 0.90 | 92 | 0 | 67 | 37 |
| 0.95 | 41 | 0 | 25 | 17 |

**What to expect of new questions:** we chose the rules with these pairs in view, so new ones will do a little worse. Of the last 230 pairs that need different answers, 3 got a wrong one when the cache first saw them. Then we fixed the causes. In Hinglish, the cache finds only exact repeats: none of our 7 rewordings. After changing a rule or a model, run `pnpm score-cache`, which is free.

**Never saved or served:**

- requests with tools, because what a tool found may have changed
- requests with a `temperature` above 1, which ask for something new each time
- requests from which personal data was removed, because `[PHONE]` can be anyone's
- requests with the chaos header
- answers that were cut off, refused, or contain personal data

**Both models are small and run on our own server,** in a service called `embedder`. If it is slow or down, a question in other words is a miss, and nothing else changes. With 50 callers at once and 35 requests a second, looking for a saved answer added 6 ms on a laptop, and 23 ms on our server.

The answers are in Postgres, with the questions, for an hour. Each team can have another time and threshold, in the [dashboard](#dashboard).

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

Add area names to run only those, such as `pnpm contract <url> routing limits`. The areas are the `*.contract.ts` files in [tests/contract](tests/contract). A full run sends about 450 short chat requests and takes a little over a minute, because one test waits for a rate limit to clear.

| Instead of a URL | Tests |
|---|---|
| `local` | Every service in this repo, with the fake LLM and an empty database |
| `real` | The same with OpenAI, Gemini and Claude. Needs all three keys in `.env`, and costs a few cents |
| `openai` | OpenAI's own API, to check the compatibility tests themselves. Costs less than a cent |

Add `--model claude-haiku-5-5` to choose which model answers.

**How providers really behave:** some tests replay answers that each of them once gave, from [recordings](apps/gateway/recordings). After changing a model or what we send, record them again with `pnpm --filter @tomato/gateway record`. That needs all three keys too, and costs less than a cent. To add another provider, follow [this guide](.claude/skills/add-provider/SKILL.md).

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

Each request is a new question, so it includes a full search for a [saved answer](#saved-answers). On the server, that search is most of what the gateway adds. **It is also the first thing to give way,** on the laptop at about 130 requests a second. One embedder can't keep up, so more questions are misses. Nothing fails.

**When a part of Tomato is away,** requests go on. We took each part away for five seconds, with 50 streams running:

| Away | Failed | What callers notice |
|---|---|---|
| Redis | 0 of 447 | Nothing. Limits aren't checked, except those of 0. If Redis hangs instead, each request takes half a second longer |
| Postgres | 0 of 434 | Nothing, for teams that sent a request in the last hour. Others get a 503, and so do requests with a [prompt](#prompts). If Postgres hangs instead, each request takes a second longer |
| Embedder | 0 of 443 | Nothing. A question in other words is a miss |
| Trace worker | 0 of 446 | Nothing. Traces wait in Redis and appear later |
| One of the two gateways, killed | 3 of 444 | The streams that it was just sending break off |

No cost was lost: afterwards, every answer that cost something was in the ledger. In a release, no stream breaks either, because the gateways restart one after the other. CI checks that with every pull request.

## Run one service alone

`pnpm dev` runs these together. To work on one, start it with `pnpm --filter @tomato/<name> start`. Set `PORT` to use another port.

| Name | Port | What it does |
|---|---|---|
| `gateway` | 4000 | Answers `/v1/chat/completions`. `/health` says whether it is running. Uses the real providers, unless `MOCK_PROVIDER_URL` is set. Then the fake LLM takes the place of all of them |
| `control-plane` | 4001 | The [dashboard](#dashboard), the MCP server, and the API for all that isn't a chat: teams, keys, routes, prompts, evals, traces and usage |
| `trace-worker` | none | Moves traces and costs from their queues in Redis to Postgres. While it is stopped, they wait |
| `eval-runner` | none | Asks the questions of [eval runs](#compare-prompts-and-models), as a customer of the gateway, which it finds at `TOMATO_URL`. After a restart it goes on where it was |
| `embedder` | 4020 | Compares questions for the cache, with two models on its own computer. The gateway finds it at `EMBEDDER_URL` |
| `mock-provider` | 4010 | The fake LLM. It speaks OpenAI's format, costs nothing, and repeats what it was sent |

**Test endpoints:** `/api/eval/team` and `/api/eval/providers` need no login, so they return a 404 unless `EVAL_HOOKS_ENABLED` is `true`. Every setting of a team is optional. Without one there is no limit, while `0` allows nothing.

**Failures on demand:** a marker in the message makes the fake LLM fail, such as `[mock 500]`, `[mock hang]` or `[mock drop-midway]`. [outcome.ts](apps/mock-provider/src/outcome.ts) lists them all.

**Changing a table:** edit [schema.ts](packages/db/src/schema.ts), run `pnpm --filter @tomato/db generate`, and commit the migration it writes. `pnpm --filter @tomato/db migrate` applies it, and so does `pnpm dev`.

## Deployment

Every merge into `main` goes live by itself:

1. CI runs the checks and builds two images: one for the embedder with its models, and one for every other service. It starts them with the server's own Compose file and Caddy settings, and runs the contract tests against them.
2. The server fetches the images, updates the database and restarts the services. The two gateways restart one after the other, and open streams get a minute to finish, so callers notice nothing.
3. The contract tests run against the live address. If one fails, the version before comes back.

Everything runs on one Ubuntu server, from [deploy/compose.yaml](deploy/compose.yaml). Only Caddy can be reached from the internet. It provides HTTPS and passes `/v1/*` to the gateway and the rest to the control plane.

**Rolling back, checking and adding a setting:** see the [deploy guide](.claude/skills/deploy/SKILL.md).

**Your own server:** point a hostname at a fresh Ubuntu server, and let in only ports 22, 80 and 443. Then run these with your own values:

```sh
ssh root@<server> 'cat > setup.sh && bash setup.sh <hostname>' < deploy/setup-server.sh
ssh root@<server> 'cd /srv/tomato && image=ghcr.io/parveshsaini/tomato/services:$(git rev-parse HEAD) &&
  docker build --target services --tag $image . && docker build --target embedder --tag $image-embedder . && deploy/start.sh'
```

The settings are in `/etc/tomato.env` on the server, with a password for the [dashboard](#dashboard). The refund agent is at `/agent`. Run `deploy/start.sh` again after changing them. A new server has the test endpoints off, and answers with the fake LLM. For real answers, put `OPENAI_API_KEY`, `GEMINI_API_KEY` and `ANTHROPIC_API_KEY` in the place of `MOCK_PROVIDER_URL`.

## What it can't do

- **It is one server.** If that is down, so is Tomato, and there is no second copy of the database.
- **Admins share one password,** or need none in a demo. So nobody can see who changed a budget.
- **It only takes text.** Images, audio and files are refused, and so are requests for more than one answer.
- **Personal data is found by its shape.** Names, postal addresses and numbers written as words [get through](#personal-data).
- **Saved answers find a third of reworded questions,** and in Hinglish only exact repeats. We chose that over [wrong answers](#saved-answers).
- **While Redis is away, budgets aren't checked.** Each cost is still written down, and counts afterwards.
- **"Best quality" comes from one task,** the [38 cases](#compare-prompts-and-models) of the refund agent. For other tasks, another model may be better.
- **An eval looks at one answer,** and not at a whole conversation.

## Why it is built this way

See the [decision log](docs/decisions.md).
