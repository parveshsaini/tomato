# Architecture

Tomato stands between a company's product teams and its LLM providers. This document explains which parts it has, what happens to a request, where data lives, and which trade-offs we made. Every single choice, with its alternative, is in the [decision log](docs/decisions.md).

- [The parts](#the-parts)
- [The life of a request](#the-life-of-a-request)
- [Choosing a provider](#choosing-a-provider)
- [Budgets and limits](#budgets-and-limits)
- [Guardrails](#guardrails)
- [Saved answers](#saved-answers)
- [Traces and costs](#traces-and-costs)
- [Prompts, evals and A/B tests](#prompts-evals-and-ab-tests)
- [The refund agent](#the-refund-agent)
- [Data model](#data-model)
- [When a part fails](#when-a-part-fails)
- [Trade-offs](#trade-offs)
- [At ten times the traffic](#at-ten-times-the-traffic)

## The parts

The platform has two halves. The **data plane** answers requests, and has to be fast and always there. The **control plane** is where people decide what the data plane should do. If the control plane is away, nobody can change a budget, but every request still gets its answer.

```mermaid
flowchart LR
  teams["Apps of the product teams"]
  agent["Refund agent"]
  people["Admins and AI assistants"]

  subgraph data["Data plane"]
    gateway["Gateway"]
    embedder["Embedder"]
  end

  subgraph control["Control plane"]
    api["Admin API, dashboard, MCP server"]
  end

  subgraph background["In the background"]
    worker["Trace worker"]
    runner["Eval runner"]
  end

  redis[("Redis<br>limits, breakers, queues")]
  postgres[("Postgres<br>teams, prompts, ledger,<br>traces, saved answers")]
  providers["OpenAI, Gemini, Claude"]

  teams --> gateway
  agent --> gateway
  runner --> gateway
  people --> api
  gateway --> providers
  gateway --> embedder
  gateway <--> redis
  gateway --> postgres
  api <--> postgres
  redis --> worker --> postgres
  runner <--> postgres
```

| Part | What it does | Remembers |
|---|---|---|
| **Gateway** | Speaks OpenAI's API, and is the only part on the path of a request. There can be any number of them | Nothing that matters. What all gateways must agree on is in Redis |
| **Control plane** | Teams, keys, budgets, routes, prompts, evals, the dashboard and the MCP server | Nothing. All of it is in Postgres |
| **Trace worker** | Moves traces and costs from the queues to Postgres | Nothing. What it hasn't finished stays in the queue |
| **Eval runner** | Asks the questions of an eval, as a customer of the gateway | Nothing. A run that stops is taken over by another runner |
| **Embedder** | Runs two small models that compare questions for the cache | Nothing |
| **Refund agent** | A customer of the platform. It knows one address and one API key | Its chats, in memory |

## The life of a request

The steps are in one file, [chat.ts](apps/gateway/src/chat.ts), in this order:

```mermaid
sequenceDiagram
  autonumber
  participant A as App
  participant G as Gateway
  participant P as Postgres
  participant R as Redis
  participant L as LLM provider
  A->>G: Chat request with an API key
  G->>P: Which team is this, and what may it do?
  Note over G: Fill in the team's prompt, then remove personal data
  Note over G: Put the providers in order, by the route's policy
  G->>R: Check the limits, and set money aside
  Note over G: Check blocked topics, if the team has any
  G->>P: Is there a saved answer?
  G->>L: Ask. On failure, ask the next one
  L-->>G: First words
  G-->>A: Stream the answer
  G->>R: Swap the money set aside for the real cost, queue the trace
  G-->>A: End of the answer
  rect rgba(128, 128, 128, 0.15)
    Note over P,R: Later, and nobody waits for it
    R->>P: The trace worker writes traces and costs
  end
```

**The hot path ends when the last piece of the answer is sent.** It only ever reads from Postgres. Writing the trace and the cost to Postgres, saving the answer for the next caller, the dashboard and the evals all come after it.

Two details of the order matter:

- **Personal data is removed right at the beginning.** Whatever comes later, such as the cache, the logs or a new feature, can only see the clean version.
- **Nothing is sent to the caller before a provider has really begun to answer.** Until then we can switch to another provider without anyone noticing. After that we never switch, because half an answer from each of two models makes no sense.

## Choosing a provider

A team sends the name of a **route** as the model, such as `support-chat`. Each route has a policy, and the policy puts the providers in order:

| Policy | First in line |
|---|---|
| `cheapest` | The lowest expected cost, from the price list |
| `fastest` | The shortest time to the first word in the last five minutes |
| `best-quality` | The highest score in our own evals |

The rest of the list is the fallback. A 5xx or a lost connection gets a second try after a short, random pause. After a 429 or ten seconds of silence, the next provider is asked at once.

**The circuit breaker** keeps an outage from slowing down every request:

```mermaid
stateDiagram-v2
  [*] --> Closed
  Closed --> Open: 5 failures in 30 s, and at least half of all calls
  Open --> HalfOpen: 15 s later
  HalfOpen --> Closed: The test request succeeds
  HalfOpen --> Open: It fails
  HalfOpen: Half-open
```

- **The state is in Redis,** so all gateways learn from each other, and exactly one real request tests a provider that was down.
- **An open breaker moves a provider to the end of the line.** It never refuses a request by itself. If everyone else has failed too, we ask that provider anyway.
- **Failures that a caller asks for with the chaos header count for that team alone.** Nobody can switch off a provider for the others.

## Budgets and limits

Fifty requests that start at the same moment would all see the same last rupee. So money is **set aside** before a request starts, and **settled** when it ends:

1. One script in Redis checks the requests per minute and the budgets, and sets aside the most that the request can cost. Nothing can come between the check and the change.
2. The provider reports its token counts. From these follows the real cost.
3. The difference goes back into the budget, and the cost goes into a queue for the ledger in Postgres.

**The ledger is the truth, and Redis only holds the running totals.** If Redis loses them, they are added up again from the ledger. It has one row for each call to a provider that cost something, also for one that broke off, and a row can't be written twice. Money is always a whole number of millionths of a rupee.

## Guardrails

| Guardrail | How it works |
|---|---|
| **Personal data** | Patterns find phone numbers, email addresses, Aadhaar numbers and PANs in every text of a request, also in the arguments of tools. If the filter fails, the request ends. Our logs go through the same filter |
| **Blocked topics** | A small LLM judges the conversation before any answer is written. Words alone can't tell that "Who should I vote for?" is about politics |
| **Answers in JSON** | We check every answer against its schema. A wrong one goes back to the model once, with the reasons. If the second is wrong too, the caller gets a clear error |

## Saved answers

A cache that compares meanings has one great danger: a wrong answer. "Is Gold cheaper than Silver?" and "Is Silver cheaper than Gold?" are 99% similar, and the answers are opposites. So similarity only finds candidates. An answer is served in other words only if all of these agree:

| Check | What it stops |
|---|---|
| 1. The team, the instructions, the earlier messages and the settings are the same, word for word | "And for Gold members?" means something else in every conversation |
| 2. The meanings are at least 0.80 similar | Questions about something else |
| 3. Both name the same facts, such as numbers, names and "not" | ₹500 and ₹5000, "before dispatch" and "after dispatch" |
| 4. A second model says that each question follows from the other | What no rule can list |

- **When in doubt, it is a miss.** On 348 pairs of questions that look alike but need different answers, similarity alone gave 179 wrong answers. With all checks, none.
- **Teams never share answers.** The team is part of every lookup.
- **Never saved,** among others: requests with tools, answers with personal data, and answers that were cut off.
- **Each lookup has a strict time limit.** A slow cache must not cost more than it saves.

## Traces and costs

The gateway puts a record of each request in a queue, a Redis stream, and goes on. A worker reads them in batches, writes them to Postgres, and only then removes them. If it crashes in between, the batch is read again, and the request's ID makes sure that nothing is counted twice.

A trace says who was asked, in which order, why, for how long and at what cost. **It never holds what was said.** The two queues differ on purpose: if Redis is away for long, traces may be dropped and counted, but a cost never is.

The dashboard and the MCP server use the same queries, so they can't disagree. p50 and p95 come from the requests themselves, because the average of two percentiles means nothing.

## Prompts, evals and A/B tests

| | When | What it answers |
|---|---|---|
| **Prompt registry** | Always | Which version is live, since when, and who decided it? A saved version never changes. Promoting one counts from the next request on, without a release |
| **Evals** | Before a change | Which version and which model give the right answers, at what speed and cost? Each case names the answers that count as right, and code marks them, not another model |
| **A/B tests** | After a change | How do two models do with real users? A hash puts each user in a group, so nobody's name is stored and everybody keeps the same model |

## The refund agent

It proves that the platform works for a real customer. Every step of a chat is a request to the gateway, and all steps of a chat can be seen together in the traces.

**The model proposes, and the code decides.** The refund tool has no field for the amount. Our code takes it from the order, and checks who the order belongs to, its age, the reason and the limit. A large refund always goes to a human, because the code sends it there and not the model. So talking the model out of its rules gains little: never more than the items cost, and at most ₹1,000 for an order.

## Data model

**Teams, and what their requests leave behind:**

```mermaid
erDiagram
  teams ||--o{ api_keys : "has"
  teams ||--o{ routes : "names its use cases"
  teams ||--o{ cache_entries : "saved answers"
  teams ||--o{ traces : "one per request"
  teams ||--o{ usage_ledger : "one per paid call"
  routes ||--o{ ab_tests : "can be split"

  teams {
    uuid id PK
    text name
    bigint budget_micro_inr
    bigint budget_tokens
    text[] blocked_topics
    float cache_threshold
    int cache_ttl_seconds
  }
  api_keys {
    uuid id PK
    uuid team_id FK
    text key_hash
    int requests_per_minute
  }
  routes {
    uuid team_id PK
    text name PK
    text policy
  }
  ab_tests {
    uuid id PK
    text route FK
    text model_a
    text model_b
    int percent_b
  }
  cache_entries {
    uuid team_id PK
    text context PK
    text question_hash PK
    vector vector
    jsonb answer
  }
  traces {
    uuid id PK
    jsonb attempts
    int status
    int duration_ms
    text cache
  }
  usage_ledger {
    uuid request_id PK
    int attempt PK
    int input_tokens
    int output_tokens
    bigint cost_micro_inr
  }
```

**Prompts, and how they are tested:**

```mermaid
erDiagram
  direction LR
  teams ||--o{ prompt_versions : "writes"
  teams ||--o{ datasets : "writes"
  prompt_versions ||--o{ prompt_promotions : "goes live"
  prompt_versions }o--o{ eval_runs : "is compared in"
  datasets ||--o{ eval_runs : "is asked in"
  eval_runs ||--o{ eval_results : "one per answer"

  prompt_versions {
    uuid team_id PK
    text name PK
    int version PK
    text text
  }
  prompt_promotions {
    bigint id PK
    int version FK
    text promoted_by
    timestamp promoted_at
  }
  datasets {
    uuid team_id PK
    text name PK
    int version PK
    jsonb content
  }
  eval_runs {
    uuid id PK
    text dataset FK
    int[] prompt_versions
    text[] models
    timestamp claimed_until
  }
  eval_results {
    uuid run_id PK
    text case_name PK
    int prompt_version PK
    text model PK
    bool passed
  }
```

These are the main columns. All of them, with the reasons, are in [schema.ts](packages/db/src/schema.ts).

| Column | Worth knowing |
|---|---|
| `key_hash` | We never store the key itself, and show it only once |
| `context` | A hash of everything that must be the same word for word |
| `attempts` | Who was asked, in which order, why, and what went wrong |
| `request_id` and `attempt` | Together the key of the ledger, so nothing is billed twice |
| `claimed_until` | Until then one runner works on the eval. If it dies, another takes over |

In Redis are only things that change with every request or can be made again: the requests of the last minute, the running totals of the budgets, the state of the breakers, and the two queues.

**Three rules hold everywhere:**

- `0` allows nothing, and an empty limit means no limit. The two are never mixed up.
- What happened is never changed: prompt versions, promotions, datasets and the ledger only grow.
- Whatever can arrive twice has a key that makes the second time harmless.

## When a part fails

| Away | What callers notice |
|---|---|
| A provider | Nothing. The next one answers, and `model` in the reply says who it was |
| Every provider | A clear 503 |
| Redis | Nothing. Limits aren't checked for that time, except those of 0. The costs still reach the ledger |
| Postgres | Nothing, for teams that sent a request in the last hour. Others get a 503, and never a false "wrong key" |
| Embedder | Nothing. Questions in other words are misses |
| Trace worker | Nothing. Traces wait in the queue and appear later |
| Control plane | Nothing. Settings can't be changed until it is back |

We tried the losses of Redis, Postgres, the embedder, the trace worker and one gateway with 50 streams running. [What happened](docs/development.md#load).

## Trade-offs

| We chose | And accept that |
|---|---|
| **Requests go on without limits while Redis is away** | A team could overspend for a while. Refusing everyone would turn our outage into theirs |
| **A request may start while any money is left** | The last one can go a little over the budget. Otherwise teams would be stopped long before it is used up |
| **The cache serves nothing in doubt** | Some reworded questions go to a model again. That costs a fraction of a rupee, and a wrong answer would cost far more |
| **Personal data is found by its shape** | It covers the four kinds that have a fixed shape. In return it takes 0.1 ms and never sends the text anywhere |
| **Blocked topics are judged before the answer** | Teams with such a list wait about 0.8 seconds longer. Nobody pays for an answer that is then thrown away |
| **JSON is checked as a whole** | It can't be streamed word by word. What was sent can't be taken back |
| **The gateway asks Postgres about the team each time** | About a millisecond for each request. A new budget or a key that was taken back counts at once |
| **Postgres holds traces and vectors as well** | One database to run instead of three. At much more traffic, traces should move to a database made for them |
| **Our own traces instead of a ready-made tool** | We build the screens ourselves. No record leaves the company, and the prices, budgets and dashboard always agree |

## At ten times the traffic

In the order in which we expect things to give way:

1. **The search for saved answers.** Its models need a processor, and it is most of what the gateway adds. When it can't keep up, more questions are misses, and nothing fails. The embedder keeps nothing, so the answer is more of them.
2. **The gateways' processors,** which pass on every piece of every stream. The state that they share is in Redis, so more gateways can start at any time.
3. **The providers' own limits.** A provider that answers with a 429 is skipped, but if all of them do, only higher limits or several accounts help.
4. **The table of traces.** The dashboard computes percentiles from single requests. With millions a day, it needs a table for each day, a histogram for each hour, or a database made for that, such as ClickHouse.
5. **Redis, last.** One request needs a handful of short commands, and one Redis handles tens of thousands of those in a second.
