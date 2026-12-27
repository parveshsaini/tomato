---
name: load-test
description: How to put Tomato under load, read the numbers, and practise the failure of one part. Use it after a change to the path of a request, before promising a number of callers, when requests are slow, or when someone asks what happens if Redis, Postgres or a gateway goes away.
---

# Load test

## Run it

```sh
docker compose up --detach --wait
pnpm dev                                                # in another terminal
pnpm load http://localhost:3000 --streams 50 --seconds 30
```

| Option | Default | Meaning |
|---|---|---|
| `--streams` | 50 | Callers at the same time |
| `--seconds` | 30 | How long they go on |
| `--pause` | 1000 | Milliseconds between the requests of a caller, give or take a half |
| `--paid` | off | Goes on although real models answer. **It costs money** |

`pnpm dev` runs every service in one process, so its numbers are worse than on the server, where each has its own.

## Read it

- **Added by the gateway** is the number to watch. It is the time from the arrival of a request to its first word, less the time that we waited for providers. It comes from the traces, so the network isn't in it. The goal is less than 50 ms at p95.
- **First word, for the caller** has the network and the provider in it. If it is much more than the other two together, the machine or the network is busy, not the gateway.
- **Went wrong** must be 0. `the stream broke off` means that an answer had begun and never ended.

Always write down the machine, the streams, the pause and the requests per second beside a number. Without them it says nothing.

## Find out what gives way first

Double `--streams` until p95 jumps, and read the log at that moment. "Couldn't look for a saved answer: It took longer than 30 ms" means that the embedder is full. Those requests go on without a saved answer.

## Practise a failure

Start a load of 30 seconds, take one part away after ten, and bring it back after twenty. On the server:

```sh
docker compose --project-name tomato-production stop redis     # then: start redis
docker compose --project-name tomato-production pause postgres # then: unpause postgres
```

`stop` refuses connections at once. `pause` is harder: it accepts them and never answers, so every time limit has to work. docs/development.md says what should happen in each case.

Afterwards, compare the ledger with the traces. This must be 0:

```sql
SELECT count(*) FROM traces t WHERE cost_micro_inr > 0
  AND NOT EXISTS (SELECT 1 FROM usage_ledger l WHERE l.request_id = t.id);
```

## Traps

- **Never against the live site with real models.** Fifty streams are about 2,000 paid answers a minute.
- **Pause between requests.** Without it, 50 streams are 130 requests a second and more. That measures how much one machine can take, not what a caller waits for.
- **Send new questions.** Otherwise most answers come from the cache, and nothing else is tested. The script does that.
- **The caller needs a machine too.** From 200 streams on, run it on another one, or it takes the processor that it measures.
