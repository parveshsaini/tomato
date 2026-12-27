---
name: add-provider
description: How to connect another LLM provider to the gateway, or move one to another model. Use it when a provider or model should be added, replaced or upgraded, when a provider changes its API, or when one refuses requests that the others accept.
---

# Add a provider

Any provider may get any request, because the others may be failing. So a new one must handle everything that callers send, including a conversation that another provider began.

Providers do things that their documentation doesn't mention. Ask the real API first and write the code second.

## 1. Choose the model

Compare models on the requests we really get: short answers, tool calls, a tool's result, and JSON. The cheapest isn't always usable, as the line on Gemini in `docs/decisions.md` shows.

Read the price page to the end. Some models cost more above a certain prompt length.

## 2. Find out what it refuses

Send it a small request for each of these. Real calls cost money, so ask the owner of the key first and keep the answers short.

| Send | What we have seen |
|---|---|
| `temperature`, `top_p`, `stop`, `stop: "\n"` | Refused by one provider or another |
| A very large token limit, and none | Too large is refused. Claude insists on a limit |
| A system message alone, or a conversation that starts or ends with the assistant | Refused |
| Two system messages, next to each other and further apart | Only the last one counts, without an error |
| Empty texts, and an assistant message with only tool calls | Refused |
| A tool call with another provider's ID, or without Gemini's signature | Refused |
| A tool without parameters, and one without arguments in the reply | The schema or the arguments are missing |
| JSON with and without a schema, also together with tools | A code fence around it, or a made-up answer instead of a tool call |
| A wrong key, and a used-up budget | A 400, which would blame the caller |

Repeat anything a model decides, such as whether to call a tool, 20 times or more. When you count, keep a 429 apart from a wrong answer.

## 3. Write it

1. **`packages/shared/src/providers.ts`:** its name. The chaos header and `/api/eval/providers` follow from that.
2. **`apps/gateway/src/providers.ts`:** address, model, price, quality and key. Of two that cost the same, the first in the list is asked first. `apps/refund-agent/page/page.js` shows the order to visitors.
3. **`apps/gateway/src/provider.ts`:** if it speaks OpenAI's format, handle its differences here. If not, give it a file of its own like `claude.ts`, with one function for the request and one for each event of the stream. Everything after that sees only OpenAI's format.
4. **Hidden thinking** stays off, because it can use up a short token limit and leave no answer.
5. **Refusals:** a 400 about our key or our budget is our failure, not the caller's. See `readRefusal`.
6. **Its key** is a new setting, so follow "Add a setting" in the `deploy` skill. The server needs it before the merge.

No provider libraries. They retry by themselves, which hides failures from our fallback and circuit breaker.

## 4. Record and test

1. Run `pnpm --filter @tomato/gateway record`. It asks every provider again, so restore the recordings you didn't mean to change.
2. Add it to `describe.each` in `provider.test.ts`, which replays the recordings.
3. Run these. The last two cost money.
   ```sh
   pnpm check
   pnpm contract real gateway --model <model>
   pnpm contract real routing breaker traces
   ```
   Repeat the paid ones a few times, because a real model words things differently each time.

If a contract test fails, decide which of the three is wrong: the test, the translation or the model. Change the test only if OpenAI's own API may behave that way too.

## 5. Write it down

Update the README and `docs/guide.md` (keys and model names), and add a line to `docs/decisions.md` for each difference that a reader would wonder about.
